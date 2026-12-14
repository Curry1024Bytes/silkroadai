/**
 * Simple pricing core (docs/PRICING-SIMPLIFY.md). Pure and I/O-free.
 *
 * One formula:  customer ¥ = base price × USD_TO_CNY_RATE × GroupRatio[tier group].
 * The base price is new-api's own unit, held once per upstream model:
 *   token    → ModelRatio / CompletionRatio / CacheRatio / CreateCacheRatio
 *   tiered   → billing_setting.billing_mode = tiered_expr + billing_setting.billing_expr
 *   per_call → ModelPrice
 * Portal never keeps a second copy of the truth; CatalogPrice rows are display
 * snapshots derived from these options.
 */
import { z } from 'zod';
import { QUOTA_PER_USD, USD_TO_CNY_RATE } from '@/lib/newapi/quota-units';
import { mirrorRowPresent, sameRatioMaps } from '@/lib/pricing-rules/options';
import {
    groupTieredExpression,
    parseCatalogTieredPricingExpression,
    buildTieredPricingExpression,
    parseTieredPricingExpression,
    type TieredPricingBuildTier,
} from './pricing-tiered-expression';
import {
    isTaskUsageExpression,
    parseVideoTokenExpression,
    rewriteVideoTokenExpression,
    type VideoTokenCell,
    type VideoTokenInput,
    type VideoTokenResolution,
} from './pricing-video-token-expression';
import { isTimeOfDayExpression } from './pricing-time-token-expression';
import {
    buildImageResolutionExpression,
    groupImagePrice,
    isImageResolutionExpression,
    parseImageResolutionExpression,
    type ImageResolutionCell,
    type ImageResolution,
} from './pricing-image-expression';
import type { TieredPricingDetails } from './pricing-publish-types';
import { scalePricingAmount } from '@/lib/models/tiered-pricing-details';
import {
    parseCatalogBillingDetails,
    scaleCatalogBillingDetails,
    type CatalogBillingDetails,
} from '@/lib/models/catalog-pricing-details';

/** ¥ per 1 unit of base price (tiered coefficients and ModelPrice). Production = 1. */
export const BASE_FX = USD_TO_CNY_RATE;
/** ModelRatio = input base $/1M ÷ this. Production (500k quota per $) = 2. */
export const RATIO_UNIT = 1_000_000 / QUOTA_PER_USD;

export const EXPR_KEY = 'billing_setting.billing_expr';
export const MODE_KEY = 'billing_setting.billing_mode';
export const GROUP_SETTING_KEY = 'group_ratio_setting.group_ratio';

export type SimpleOptionKey =
    | 'ModelRatio'
    | 'CompletionRatio'
    | 'ModelPrice'
    | 'CacheRatio'
    | 'CreateCacheRatio'
    | typeof MODE_KEY
    | typeof EXPR_KEY
    | 'GroupRatio'
    | typeof GROUP_SETTING_KEY;

export interface TokenBasePrice {
    mode: 'token';
    input: number;
    output: number;
    cache_read: number | null;
    cache_write: number | null;
}
export interface TieredBasePrice {
    mode: 'tiered';
    tiers: TieredPricingBuildTier[];
}
export interface PerCallBasePrice {
    mode: 'per_call';
    price: number;
    unit?: 'image';
}
export interface ImageResolutionBasePrice {
    mode: 'image_resolution';
    groupOverride?: true;
    cells: ImageResolutionCell[];
    fallbackResolution: ImageResolution;
}
/**
 * A Seedance task-usage matrix: eight coefficients (currency per 1M tokens) by
 * output resolution and reference video. Read here, written only through the
 * official-price discount quote, never through save_model.
 */
export interface VideoTokenBasePrice {
    mode: 'video_token';
    cells: VideoTokenCell[];
    fallback: { resolution: VideoTokenResolution; video_input: VideoTokenInput };
}
/** Base prices save_model can write. */
export type EditableBasePrice = TokenBasePrice | TieredBasePrice | PerCallBasePrice | ImageResolutionBasePrice;
export type BasePrice = EditableBasePrice | VideoTokenBasePrice;

export class SimplePricingError extends Error {
    constructor(
        public code: string,
        message: string,
        public status = 409,
    ) {
        super(message);
        this.name = 'SimplePricingError';
    }
}

const amount = z.number().finite().nonnegative().max(1_000_000);
const optionalAmount = amount.nullable();
const tierSchema = z
    .object({
        max_input_tokens: z.number().int().positive().max(100_000_000).nullable(),
        max_inclusive: z.boolean(),
        rates: z
            .object({
                input: amount,
                output: amount,
                cache_read: optionalAmount,
                cache_write: optionalAmount,
                cache_write_1h: optionalAmount,
                cache_write_12h: optionalAmount.optional(),
                audio_input: optionalAmount.optional(),
            })
            .strict(),
    })
    .strict();

export const basePriceSchema: z.ZodType<EditableBasePrice> = z.discriminatedUnion('mode', [
    z
        .object({
            mode: z.literal('token'),
            input: amount.positive('输入价须大于 0。'),
            output: amount,
            cache_read: optionalAmount,
            cache_write: optionalAmount,
        })
        .strict(),
    z.object({ mode: z.literal('tiered'), tiers: z.array(tierSchema).min(1).max(8) }).strict(),
    z.object({ mode: z.literal('per_call'), price: amount.positive('按次价须大于 0。') }).strict(),
    z
        .object({
            mode: z.literal('image_resolution'),
            cells: z
                .array(z.object({ resolution: z.enum(['1K', '2K', '4K']), price: amount.positive() }).strict())
                .length(3),
            fallbackResolution: z.literal('4K'),
        })
        .strict(),
]);

// ── helpers ──

export function round(value: number, places = 12): number {
    return Number(value.toFixed(places));
}

export function sameNumber(a: number, b: number): boolean {
    if (a === b) return true;
    return Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * 1e-9;
}

function finiteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// Each options snapshot may be read by hundreds of models. Never reuse a parsed value across snapshots.
type ParsedOption = { raw: string; value: Record<string, unknown> };
const parsedOptions = new WeakMap<Record<string, unknown>, Map<string, ParsedOption>>();

/** Option dictionaries arrive as JSON strings or objects; absence is allowed only when `optional`. */
function readOptionDict(
    options: Record<string, unknown>,
    key: string,
    optional = false,
): Readonly<Record<string, unknown>> {
    if (!Object.hasOwn(options, key)) {
        if (optional) return {};
        throw new SimplePricingError('pricing_options_invalid', `未读到 new-api 的 ${key} 配置。`, 503);
    }
    const raw = options[key];
    let parsed = raw;
    if (typeof parsed === 'string') {
        if (!parsed.trim() && optional) return {};
        const cached = parsedOptions.get(options)?.get(key);
        if (cached?.raw === parsed) return cached.value;
        try {
            parsed = JSON.parse(parsed);
        } catch {
            parsed = null;
        }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new SimplePricingError('pricing_options_invalid', `new-api 的 ${key} 配置格式无效。`, 503);
    const value = parsed as Record<string, unknown>;
    if (typeof raw === 'string') {
        const entries = parsedOptions.get(options) ?? new Map<string, ParsedOption>();
        entries.set(key, { raw, value });
        parsedOptions.set(options, entries);
    }
    return value;
}

/** Write planners need an independent dictionary for each proposed change. */
export function optionDict(options: Record<string, unknown>, key: string, optional = false): Record<string, unknown> {
    return { ...readOptionDict(options, key, optional) };
}

function completionMeta(options: Record<string, unknown>, name: string): { ratio: number; locked: boolean } | null {
    const meta = readOptionDict(options, 'CompletionRatioMeta', true)[name];
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
    const { ratio, locked } = meta as { ratio?: unknown; locked?: unknown };
    return finiteNumber(ratio) ? { ratio, locked: locked === true } : null;
}

// ── read ──

/** The base price new-api actually bills for `name`, or null when unpriced. */
export function readBasePrice(options: Record<string, unknown>, name: string, group?: string): BasePrice | null {
    const modes = readOptionDict(options, MODE_KEY, true);
    const override =
        modes[name] === 'tiered_expr' && group
            ? groupTieredExpression(readOptionDict(options, 'llmroute_pricing.group_billing_expr', true), name, group)
            : undefined;
    const imagePrice = groupImagePrice(override);
    if (imagePrice !== null) return { mode: 'per_call', price: imagePrice, unit: 'image' };
    if (override && isImageResolutionExpression(override))
        return { mode: 'image_resolution', groupOverride: true, ...parseImageResolutionExpression(override, name) };
    if (hasStructuredMediaPrice(options, name))
        throw new SimplePricingError(
            'pricing_media_readonly',
            '该模型使用图片或视频计费规则，请在 new-api 修改基础价后同步目录。',
        );
    if (hasTimeOfDayPrice(options, name)) throw timeOfDayReadonly();
    if (hasRequestRulePrice(options, name)) throw requestRuleReadonly();
    if (modes[name] === 'tiered_expr') {
        const expression = override ?? readOptionDict(options, EXPR_KEY, true)[name];
        if (typeof expression !== 'string') return null;
        if (isImageResolutionExpression(expression))
            return { mode: 'image_resolution', ...parseImageResolutionExpression(expression, name) };
        if (isTaskUsageExpression(expression)) {
            const parsed = parseVideoTokenExpression(expression, name);
            return { mode: 'video_token', cells: parsed.cells, fallback: parsed.fallback };
        }
        const parsed = parseTieredPricingExpression(expression);
        return {
            mode: 'tiered',
            tiers: parsed.tiers.map((tier) => ({
                max_input_tokens: tier.max_input_tokens,
                max_inclusive: tier.max_inclusive,
                rates: { ...tier.rates },
            })),
        };
    }
    const price = readOptionDict(options, 'ModelPrice')[name];
    if (finiteNumber(price)) return { mode: 'per_call', price };
    const ratio = readOptionDict(options, 'ModelRatio')[name];
    if (!finiteNumber(ratio)) return null;
    const input = round(ratio * RATIO_UNIT);
    const completion = completionMeta(options, name)?.ratio ?? readOptionDict(options, 'CompletionRatio')[name];
    const cache = readOptionDict(options, 'CacheRatio', true)[name];
    const create = readOptionDict(options, 'CreateCacheRatio', true)[name];
    return {
        mode: 'token',
        input,
        output: round(input * (finiteNumber(completion) ? completion : 1)),
        cache_read: finiteNumber(cache) ? round(input * cache) : null,
        cache_write: finiteNumber(create) ? round(input * create) : null,
    };
}

/**
 * Peak/off-peak pricing (`weekday()`/`hour()`/`now()` in a tiered expression) is shown in the catalog but
 * maintained in new-api. Any base-price save here would replace the whole time-conditioned formula.
 */
export function hasTimeOfDayPrice(options: Record<string, unknown>, name: string): boolean {
    return (
        readOptionDict(options, MODE_KEY, true)[name] === 'tiered_expr' &&
        isTimeOfDayExpression(readOptionDict(options, EXPR_KEY, true)[name])
    );
}

/** Request-rule multipliers are retained for catalog display, but cannot be edited as one scalar tariff. */
export function hasRequestRulePrice(options: Record<string, unknown>, name: string): boolean {
    if (readOptionDict(options, MODE_KEY, true)[name] !== 'tiered_expr') return false;
    const expression = readOptionDict(options, EXPR_KEY, true)[name];
    if (typeof expression !== 'string') return false;
    try {
        return parseCatalogTieredPricingExpression(expression).request_multipliers.length > 0;
    } catch {
        return false;
    }
}

function timeOfDayReadonly(): SimplePricingError {
    return new SimplePricingError(
        'pricing_time_readonly',
        '该模型按高峰、非高峰时段计价，请在 new-api 修改公式后同步目录；这里只展示，不能保存。',
    );
}

function requestRuleReadonly(): SimplePricingError {
    return new SimplePricingError(
        'pricing_request_rule_readonly',
        '该模型包含按请求参数变化的计费倍率，请在 new-api 修改公式后同步目录；这里只展示，不能保存。',
    );
}

export function hasStructuredMediaPrice(options: Record<string, unknown>, name: string): boolean {
    const expr = readOptionDict(options, EXPR_KEY, true)[name];
    const mode = readOptionDict(options, MODE_KEY, true)[name];
    const hasTaskBilling = Object.hasOwn(readOptionDict(options, 'billing_setting.task_billing_pricing', true), name);
    // Seedance stores task metadata alongside its token formula. Treat that
    // combination as editable video-token pricing only when the strict matrix
    // parser accepts it; malformed or other task billing stays read-only.
    let taskBillingIsVideoToken = false;
    if (hasTaskBilling && mode === 'tiered_expr' && typeof expr === 'string' && isTaskUsageExpression(expr)) {
        try {
            parseVideoTokenExpression(expr, name);
            taskBillingIsVideoToken = true;
        } catch {
            // Keep the media rule read-only when the formula is unsupported.
        }
    }
    return (
        Object.hasOwn(readOptionDict(options, 'ImageResolutionPrice', true), name) ||
        (hasTaskBilling && !taskBillingIsVideoToken) ||
        mode === 'per-second' ||
        (mode === 'tiered_expr' && typeof expr === 'string' && /\bimg(?:_cr)?\b/.test(expr))
    );
}

const MODEL_KEYS: SimpleOptionKey[] = [
    'ModelRatio',
    'CompletionRatio',
    'CacheRatio',
    'CreateCacheRatio',
    'ModelPrice',
    EXPR_KEY,
    MODE_KEY,
];

/** Stable view of every option entry that prices `name`; used as the optimistic-lock token. */
export function modelOptionState(options: Record<string, unknown>, name: string): string {
    return JSON.stringify(
        MODEL_KEYS.map((key) => {
            const dict = readOptionDict(
                options,
                key,
                key !== 'ModelRatio' && key !== 'CompletionRatio' && key !== 'ModelPrice',
            );
            return [key, Object.hasOwn(dict, name) ? dict[name] : null];
        }),
    );
}

// ── write plans ──

export interface OptionWrite {
    key: SimpleOptionKey;
    /** Complete next dictionary; only `entry` differs from what was read. */
    value: Record<string, unknown>;
    entry: string;
    /** Target value of `entry`; undefined means the entry is removed. */
    target: unknown;
}

function setEntry(
    options: Record<string, unknown>,
    key: SimpleOptionKey,
    name: string,
    target: unknown,
    optional = true,
): OptionWrite | null {
    const dict = optionDict(options, key, optional);
    const present = Object.hasOwn(dict, name);
    if (target === undefined) {
        if (!present) return null;
        delete dict[name];
    } else {
        const current = dict[name];
        if (
            present &&
            (current === target ||
                (typeof current === 'number' && typeof target === 'number' && sameNumber(current, target)))
        )
            return null;
        dict[name] = target;
    }
    return { key, value: dict, entry: name, target };
}

/**
 * Minimal, ordered option writes that make new-api bill `base` for `name`.
 * Order keeps every intermediate state billable: new pricing keys are written
 * before the mode switch; obsolete keys are removed after it.
 */
export function canConvertImageComponentPrice(options: Record<string, unknown>, name: string): boolean {
    const expression = readOptionDict(options, EXPR_KEY, true)[name];
    if (Object.hasOwn(readOptionDict(options, 'llmroute_pricing.group_billing_expr', true), name)) return false;
    if (!(
        readOptionDict(options, MODE_KEY, true)[name] === 'tiered_expr' &&
        typeof expression === 'string' &&
        /\bimg(?:_cr)?\b/.test(expression) &&
        !/\bcc(?:1h)?\b/.test(expression) &&
        !Object.hasOwn(readOptionDict(options, 'ImageResolutionPrice', true), name) &&
        !Object.hasOwn(readOptionDict(options, 'billing_setting.task_billing_pricing', true), name) &&
        !Object.keys(readOptionDict(options, 'billing_setting.plugin_billing_expr', true)).some((key) =>
            key.endsWith(`::${name}`),
        ) &&
        !isTaskUsageExpression(expression) &&
        !hasTimeOfDayPrice(options, name)
    ))
        return false;
    try {
        return (
            parseTieredPricingExpression(expression.replace(/\bimg_cr\b/g, 'cc1h').replace(/\bimg\b/g, 'cc')).tiers
                .length === 1
        );
    } catch {
        return false;
    }
}

export function planModelWrites(
    options: Record<string, unknown>,
    name: string,
    base: EditableBasePrice,
): OptionWrite[] {
    if (
        hasStructuredMediaPrice(options, name) &&
        !(base.mode === 'image_resolution' && canConvertImageComponentPrice(options, name))
    )
        throw new SimplePricingError(
            'pricing_media_readonly',
            '该模型的图片或视频计费规则须在 new-api 修改，再同步目录。',
        );
    if (hasTimeOfDayPrice(options, name)) throw timeOfDayReadonly();
    if (hasRequestRulePrice(options, name)) throw requestRuleReadonly();
    if (
        readOptionDict(options, MODE_KEY, true)[name] === 'tiered_expr' &&
        isTaskUsageExpression(readOptionDict(options, EXPR_KEY, true)[name])
    )
        throw new SimplePricingError(
            'pricing_video_token_quote_only',
            '该模型按分辨率和参考视频计价，请在视频报价里按官方价和折扣改价，不能改成其他计费方式。',
        );
    const parsed = basePriceSchema.parse(base);
    const early: Array<OptionWrite | null> = [];
    const late: Array<OptionWrite | null> = [];
    const modes = readOptionDict(options, MODE_KEY, true);
    if (parsed.mode === 'token') {
        const completion = round(parsed.output / parsed.input);
        const meta = completionMeta(options, name);
        if (meta?.locked && !sameNumber(meta.ratio, completion))
            throw new SimplePricingError(
                'pricing_completion_locked',
                `new-api 锁定了「${name}」的输出倍率为 ${meta.ratio},输出价只能是输入价的 ${meta.ratio} 倍;如需其他输出价请改用阶梯形态。`,
            );
        early.push(
            setEntry(options, 'ModelRatio', name, round(parsed.input / RATIO_UNIT), false),
            setEntry(options, 'CompletionRatio', name, completion, false),
            setEntry(
                options,
                'CacheRatio',
                name,
                parsed.cache_read === null ? undefined : round(parsed.cache_read / parsed.input),
            ),
            setEntry(
                options,
                'CreateCacheRatio',
                name,
                parsed.cache_write === null ? undefined : round(parsed.cache_write / parsed.input),
            ),
        );
        late.push(
            setEntry(options, 'ModelPrice', name, undefined, false),
            setEntry(options, MODE_KEY, name, undefined),
            setEntry(options, EXPR_KEY, name, undefined),
        );
    } else if (parsed.mode === 'tiered') {
        if (!Object.hasOwn(options, MODE_KEY) || !Object.hasOwn(options, EXPR_KEY))
            throw new SimplePricingError('pricing_tiered_unsupported', '当前 new-api 版本不支持阶梯计费。');
        const expression = buildTieredPricingExpression(parsed.tiers);
        const ratios = readOptionDict(options, 'ModelRatio');
        // new-api still wants a ratio for the model to be listed; it never bills it in tiered mode.
        if (!finiteNumber(ratios[name])) {
            const first = parsed.tiers[0].rates;
            early.push(setEntry(options, 'ModelRatio', name, round(first.input / RATIO_UNIT), false));
            if (first.input > 0)
                early.push(setEntry(options, 'CompletionRatio', name, round(first.output / first.input), false));
        }
        early.push(setEntry(options, EXPR_KEY, name, expression), setEntry(options, MODE_KEY, name, 'tiered_expr'));
        late.push(setEntry(options, 'ModelPrice', name, undefined, false));
    } else if (parsed.mode === 'image_resolution') {
        if (!Object.hasOwn(options, MODE_KEY) || !Object.hasOwn(options, EXPR_KEY))
            throw new SimplePricingError('pricing_image_unsupported', '当前 new-api 版本不支持按规格计费。');
        const expression = buildImageResolutionExpression(parsed.cells);
        early.push(setEntry(options, EXPR_KEY, name, expression), setEntry(options, MODE_KEY, name, 'tiered_expr'));
        late.push(setEntry(options, 'ModelPrice', name, undefined, false));
    } else {
        early.push(setEntry(options, 'ModelPrice', name, parsed.price, false));
        if (modes[name] !== undefined) early.push(setEntry(options, MODE_KEY, name, undefined));
        late.push(setEntry(options, EXPR_KEY, name, undefined));
    }
    return [...early, ...late].filter((write): write is OptionWrite => write !== null);
}

/**
 * The single write that reprices a video-token matrix: the same expression with
 * only its eight coefficients replaced. Mode, ModelRatio and ModelPrice stay as
 * they are; an empty list means new-api already bills these coefficients.
 */
export function planVideoTokenWrites(
    options: Record<string, unknown>,
    name: string,
    cells: VideoTokenCell[],
): OptionWrite[] {
    if (readOptionDict(options, MODE_KEY, true)[name] !== 'tiered_expr')
        throw new SimplePricingError('pricing_video_token_invalid', '该模型已不再按视频 token 公式计费，请刷新。');
    const expression = readOptionDict(options, EXPR_KEY, true)[name];
    if (typeof expression !== 'string' || !isTaskUsageExpression(expression))
        throw new SimplePricingError('pricing_video_token_invalid', '未读到该模型的视频计费公式，请刷新。');
    if (Object.hasOwn(readOptionDict(options, 'ModelPrice'), name))
        throw new SimplePricingError('pricing_tiered_ambiguous', '该模型同时配置了按次价格，请先在 new-api 核对。');
    const next = rewriteVideoTokenExpression(expression, cells, name);
    const write = setEntry(options, EXPR_KEY, name, next);
    return write ? [write] : [];
}

/**
 * GroupRatio, plus group_ratio_setting.group_ratio when new-api keeps a row for
 * it. Both keys feed one in-memory map that new-api reloads from the database
 * every 60s, so the copy is always written with the complete GroupRatio value.
 * Patching one entry into the copy could truncate the live map to the groups the
 * copy happened to contain (see src/lib/pricing-rules/options.ts).
 */
export function planGroupRatioWrites(options: Record<string, unknown>, group: string, ratio: number): OptionWrite[] {
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1000)
        throw new SimplePricingError('pricing_ratio_invalid', '档次倍率须为 0 到 1000 之间的正数。', 400);
    const target = round(ratio, 6);
    const writes: OptionWrite[] = [];
    const classic = setEntry(options, 'GroupRatio', group, target, false);
    if (classic) writes.push(classic);
    const next = classic ? classic.value : optionDict(options, 'GroupRatio');
    if (
        mirrorRowPresent(options, GROUP_SETTING_KEY) &&
        !sameRatioMaps(optionDict(options, GROUP_SETTING_KEY, true), next)
    )
        writes.push({ key: GROUP_SETTING_KEY, value: { ...next }, entry: group, target });
    return writes;
}

/** Keys whose readback does not hold the planned entry. */
export function unverifiedWrites(readback: Record<string, unknown>, writes: OptionWrite[]): string[] {
    return writes
        .filter((write) => {
            const dict = optionDict(readback, write.key, true);
            if (write.target === undefined) return Object.hasOwn(dict, write.entry);
            const actual = dict[write.entry];
            if (typeof write.target === 'number')
                return typeof actual !== 'number' || !sameNumber(actual, write.target);
            return actual !== write.target;
        })
        .map((write) => write.key);
}

export function groupRatioOf(options: Record<string, unknown>, group: string): number | null {
    const ratio = readOptionDict(options, 'GroupRatio')[group];
    return finiteNumber(ratio) && ratio > 0 ? ratio : null;
}

// ── customer prices (CatalogPrice snapshot shape) ──

export interface CatalogAmounts {
    input_cny_per_1m: number | null;
    output_cny_per_1m: number | null;
    per_image_cny: number | null;
    billing_details: CatalogBillingDetails | null;
}

function cny(value: number, groupRatio: number): number {
    return round(value * BASE_FX * groupRatio);
}

export function customerPrice(
    base: TokenBasePrice | TieredBasePrice | (PerCallBasePrice & { unit?: never }),
    groupRatio: number,
): CatalogAmounts & { billing_details: TieredPricingDetails | null };
export function customerPrice(base: BasePrice, groupRatio: number): CatalogAmounts;
export function customerPrice(base: BasePrice, groupRatio: number): CatalogAmounts {
    if (base.mode === 'image_resolution')
        return {
            input_cny_per_1m: null,
            output_cny_per_1m: null,
            per_image_cny: null,
            billing_details: scaleCatalogBillingDetails(
                parseCatalogBillingDetails({
                    version: 1,
                    mode: 'media',
                    unit: 'cny_per_image',
                    default_price: null,
                    resolution_prices: Object.fromEntries(base.cells.map((cell) => [cell.resolution, cell.price])),
                })!,
                groupRatio * BASE_FX,
            ),
        };
    if (base.mode === 'video_token')
        return {
            input_cny_per_1m: null,
            output_cny_per_1m: null,
            per_image_cny: null,
            // Same scaling as the catalog sync (groupRatio × fx), so snapshots compare equal.
            billing_details: scaleCatalogBillingDetails(
                parseCatalogBillingDetails({
                    version: 1,
                    mode: 'video_token',
                    unit: 'cny_per_million_tokens',
                    cells: base.cells,
                })!,
                groupRatio * BASE_FX,
            ),
        };
    if (base.mode === 'per_call' && base.unit === 'image') {
        const price = scalePricingAmount(base.price, groupRatio * BASE_FX);
        return {
            input_cny_per_1m: null,
            output_cny_per_1m: null,
            per_image_cny: price,
            billing_details: {
                version: 1,
                mode: 'media',
                unit: 'cny_per_image',
                default_price: price,
                resolution_prices: {},
            },
        };
    }
    if (base.mode === 'per_call')
        return {
            input_cny_per_1m: null,
            output_cny_per_1m: null,
            per_image_cny: round(cny(base.price, groupRatio), 4),
            billing_details: null,
        };
    const tiers =
        base.mode === 'token'
            ? [
                  {
                      max_input_tokens: null,
                      max_inclusive: false,
                      rates: {
                          input: base.input,
                          output: base.output,
                          cache_read: base.cache_read,
                          cache_write: base.cache_write,
                          cache_write_1h: null,
                      },
                  },
              ]
            : base.tiers;
    const first = tiers[0].rates;
    const hasCache = tiers.some((tier) => tier.rates.cache_read !== null || tier.rates.cache_write !== null);
    const details: TieredPricingDetails | null =
        base.mode === 'tiered' || hasCache
            ? {
                  version: 1,
                  mode: 'tiered_token',
                  unit: 'cny_per_million_tokens',
                  semantics: 'whole_request',
                  tiers: tiers.map((tier, index) => {
                      const prior = index > 0 ? tiers[index - 1] : null;
                      const optional = (value: number | null) => (value === null ? null : cny(value, groupRatio));
                      return {
                          name: base.mode === 'token' ? 'uniform' : index === 0 ? 'base' : `tier_${index + 1}`,
                          min_input_tokens: prior?.max_input_tokens ?? null,
                          max_input_tokens: tier.max_input_tokens,
                          min_inclusive: prior ? !prior.max_inclusive : false,
                          max_inclusive: tier.max_input_tokens === null ? false : tier.max_inclusive,
                          rates: {
                              input: cny(tier.rates.input, groupRatio),
                              output: cny(tier.rates.output, groupRatio),
                              cache_read: optional(tier.rates.cache_read),
                              cache_write: optional(tier.rates.cache_write),
                              cache_write_1h: optional(tier.rates.cache_write_1h),
                              ...(tier.rates.cache_write_12h === undefined
                                  ? {}
                                  : { cache_write_12h: optional(tier.rates.cache_write_12h) }),
                              ...(tier.rates.audio_input === undefined
                                  ? {}
                                  : { audio_input: optional(tier.rates.audio_input) }),
                          },
                      };
                  }),
              }
            : null;
    return {
        input_cny_per_1m: round(cny(first.input, groupRatio), 4),
        output_cny_per_1m: round(cny(first.output, groupRatio), 4),
        per_image_cny: null,
        billing_details: details,
    };
}

function sameScalar(a: number | null, b: number | null): boolean {
    if (a === null || b === null) return a === b;
    return Math.abs(a - b) < 0.00005 + 1e-9;
}

export type CatalogDiffField =
    | 'input'
    | 'output'
    | 'per_call'
    | 'cache_read'
    | 'cache_write'
    | 'cache_write_1h'
    | 'cache_write_12h'
    | 'audio_input'
    | 'tier_count'
    | 'bound'
    | 'billing_rule';

/** One field where the displayed catalog differs from new-api billing. `tier` is null for a single-rate price. */
export interface CatalogDiff {
    tier: number | null;
    field: CatalogDiffField;
    catalog: number | null;
    expected: number | null;
}

const RATE_KEYS = [
    'input',
    'output',
    'cache_read',
    'cache_write',
    'cache_write_1h',
    'cache_write_12h',
    'audio_input',
] as const;

/**
 * Where the displayed catalog row differs from what new-api bills; empty = match.
 * Multi-tier details must match; single-tier cache details are compared only when a row has them.
 */
export function catalogDiffs(catalog: CatalogAmounts, expected: CatalogAmounts): CatalogDiff[] {
    const diffs: CatalogDiff[] = [];
    const scalar = (field: CatalogDiffField, a: number | null, b: number | null) => {
        if (!sameScalar(a, b)) diffs.push({ tier: null, field, catalog: a, expected: b });
    };
    scalar('input', catalog.input_cny_per_1m, expected.input_cny_per_1m);
    scalar('output', catalog.output_cny_per_1m, expected.output_cny_per_1m);
    scalar('per_call', catalog.per_image_cny, expected.per_image_cny);
    const seen = new Set(diffs.map((diff) => diff.field));
    const push = (diff: CatalogDiff) => {
        // A single-rate input/output difference is already reported by the scalar check.
        if (diff.tier === null && seen.has(diff.field)) return;
        diffs.push(diff);
    };

    const want = expected.billing_details;
    const have = catalog.billing_details;
    if ((want && want.mode !== 'tiered_token') || (have && have.mode !== 'tiered_token')) {
        const canonical = (value: unknown): string =>
            value && typeof value === 'object'
                ? JSON.stringify(
                      Object.entries(value)
                          .sort(([a], [b]) => a.localeCompare(b))
                          .map(([k, v]) => [k, canonical(v)]),
                  )
                : JSON.stringify(value);
        if (canonical(want) !== canonical(have))
            push({ tier: null, field: 'billing_rule', catalog: null, expected: null });
        return diffs;
    }
    // Scalars already cover a single uniform rate; details only matter for real tiers or cache prices.
    const needsDetails = (details: TieredPricingDetails | null) =>
        !!details &&
        (details.tiers.length > 1 ||
            details.tiers.some(
                (tier) =>
                    tier.rates.cache_read !== null ||
                    tier.rates.cache_write !== null ||
                    tier.rates.cache_write_1h != null ||
                    tier.rates.cache_write_12h != null ||
                    tier.rates.audio_input != null,
            ));
    if (!want || !have) {
        const present = want ?? have;
        if (!present || !needsDetails(present)) return diffs;
        if (present.tiers.length > 1)
            push({
                tier: null,
                field: 'tier_count',
                catalog: have ? have.tiers.length : null,
                expected: want ? want.tiers.length : null,
            });
        else
            for (const key of [
                'cache_read',
                'cache_write',
                'cache_write_1h',
                'cache_write_12h',
                'audio_input',
            ] as const) {
                const value = present.tiers[0].rates[key];
                if (value != null)
                    push({ tier: null, field: key, catalog: have ? value : null, expected: want ? value : null });
            }
        return diffs;
    }
    if (want.tiers.length !== have.tiers.length) {
        push({ tier: null, field: 'tier_count', catalog: have.tiers.length, expected: want.tiers.length });
        return diffs;
    }
    const single = want.tiers.length === 1;
    want.tiers.forEach((tier, index) => {
        const other = have.tiers[index];
        const at = single ? null : index;
        if (tier.max_input_tokens !== other.max_input_tokens || tier.max_inclusive !== other.max_inclusive)
            push({ tier: at, field: 'bound', catalog: other.max_input_tokens, expected: tier.max_input_tokens });
        for (const key of RATE_KEYS) {
            const a = other.rates[key] ?? null;
            const b = tier.rates[key] ?? null;
            if (a === null || b === null ? a !== b : !sameNumber(a, b))
                push({ tier: at, field: key, catalog: a, expected: b });
        }
    });
    return diffs;
}

/** Does the displayed catalog row match what new-api bills? */
export function catalogMatches(catalog: CatalogAmounts, expected: CatalogAmounts): boolean {
    return catalogDiffs(catalog, expected).length === 0;
}
