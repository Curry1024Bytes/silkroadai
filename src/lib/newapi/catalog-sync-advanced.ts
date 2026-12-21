import 'server-only';
import {
    groupTieredExpression,
    parseCatalogTieredPricingExpression,
    parseTieredPricingExpression,
} from '@/lib/admin/pricing-tiered-expression';
import { isTaskUsageExpression, parseVideoTokenExpression } from '@/lib/admin/pricing-video-token-expression';
import { isTimeOfDayExpression, parseTimeTokenExpression } from '@/lib/admin/pricing-time-token-expression';
import {
    groupImagePrice,
    isImageResolutionExpression,
    parseImageResolutionExpression,
} from '@/lib/admin/pricing-image-expression';
import { IMAGE_FX } from './pricing-sync';
import {
    parseCatalogBillingDetails,
    primaryTokenRates,
    scaleCatalogBillingDetails,
    type CatalogBillingDetails,
} from '@/lib/models/catalog-pricing-details';
import type { RawSyncPrices, SyncPriceResult } from './catalog-sync-prices';
import {
    AIGAS_SEEDANCE_CALL_GROUP,
    pluginCallPrice,
    AIGAS_SEEDANCE_CALL_PLUGIN_KEY,
    isAigasSeedanceCallModel,
} from '@/lib/aigas-seedance-call';

export function syncDictionary(raw: unknown, name: string): Record<string, unknown> {
    if (raw === undefined) return {};
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${name} 配置格式无效`);
    return parsed as Record<string, unknown>;
}
const own = (dict: Record<string, unknown>, key: string) => (Object.hasOwn(dict, key) ? dict[key] : undefined);

/** Convert new-api's model-scoped discount config to the catalog's display contract. */
export function catalogScheduledDiscount(raw: unknown, model: string): Record<string, unknown> | null {
    const discount = own(syncDictionary(raw, 'scheduled_discount'), model);
    if (discount === undefined) return null;
    const d = syncDictionary(discount, 'scheduled_discount');
    if (typeof d.enabled !== 'boolean') throw new Error('限时折扣配置无效');
    if (!d.enabled) return null;
    if (Array.isArray(d.windows) && d.windows.length > 0) {
        return {
            windows: d.windows.map((window) => {
                const value = syncDictionary(window, 'scheduled_discount.windows');
                return {
                    start: value.start,
                    end: value.end,
                    timezone: 'Asia/Shanghai',
                    multiplier: value.discount,
                    ...(value.weekdays === undefined ? {} : { weekdays: value.weekdays }),
                    ...(value.priority === undefined ? {} : { priority: value.priority }),
                };
            }),
        };
    }
    return {
        start: d.start,
        end: d.end,
        timezone: 'Asia/Shanghai',
        multiplier: d.discount,
    };
}

/** The supported image expression is a complete linear tier, never executable code or a partial match. */
function componentExpression(expression: string): CatalogBillingDetails {
    if (/\bcc(?:1h)?\b/.test(expression)) throw new Error('图片表达式包含不支持的缓存写入项');
    // Reuse the bounded, exact-decimal grammar. These aliases are only a parsing projection;
    // no expression is executed or written back to new-api.
    const projected = expression.replace(/\bimg_cr\b/g, 'cc1h').replace(/\bimg\b/g, 'cc');
    const parsed = parseTieredPricingExpression(projected);
    if (parsed.tiers.length !== 1) throw new Error('图片表达式暂不支持分档');
    const values = parsed.tiers[0].rates;
    return parseCatalogBillingDetails({
        version: 1,
        mode: 'component_token',
        unit: 'cny_per_million_tokens',
        rates: {
            input: values.input,
            output: values.output,
            cache_read: values.cache_read,
            image_input: values.cache_write,
            image_cache_read: values.cache_write_1h,
        },
    })!;
}

export function readTaskPluginKey(type: unknown, setting: unknown): string | undefined {
    if (type !== 61 && type !== 65) return undefined; // Fork and official builds use different Task Plugin IDs.
    try {
        const parsed: unknown = typeof setting === 'string' ? JSON.parse(setting) : setting;
        if (!parsed || typeof parsed !== 'object' || !('task_plugin_key' in parsed)) return undefined;
        return typeof parsed.task_plugin_key === 'string' ? parsed.task_plugin_key : undefined;
    } catch {
        return undefined;
    }
}

export const AIGAS_TASK_PLUGIN_KEY = 'aigas-seedance';
export const AIGAS_AUDIO_PLUGIN_KEY = 'aigas-audio';
export const AIGAS_AUDIO_MODEL = 'seed-audio-1.5';
const AIGAS_SECOND_PRICE_PLUGINS = new Set([AIGAS_TASK_PLUGIN_KEY, 'aigas-wan']);

export function isAigasSecondPricePlugin(key: string | undefined): key is string {
    return key !== undefined && AIGAS_SECOND_PRICE_PLUGINS.has(key);
}

/** Read the supported fixed per-second form without depending on a provider plugin name. */
export function pluginSecondPrice(expression: unknown): number {
    const match =
        typeof expression === 'string' &&
        /^tier\(\s*"base"\s*,\s*u\(\s*"seconds"\s*\)\s*\*\s*((?:0|[1-9]\d*)(?:\.\d+)?)\s*\)$/.exec(expression.trim());
    const price = match ? Number(match[1]) : NaN;
    if (!Number.isFinite(price) || price <= 0) throw new Error('渠道专属表达式不符合固定秒价格式');
    return price;
}

// Keep the AIGAS-named export for AIGAS-specific workflows and compatibility.
export const aigasSecondPrice = pluginSecondPrice;

export { pluginCallPrice };

/** Keep the audio-specific export for compatibility with its dedicated retail editor. */
export const aigasAudioCallPrice = pluginCallPrice;

export function advancedSyncPrice(
    raw: RawSyncPrices,
    model: string,
    groupRatio: number,
    taskPluginKey?: string,
    group?: string,
): SyncPriceResult | null {
    try {
        const mode = own(syncDictionary(raw.billingMode, 'billing_mode'), model);
        const image = own(syncDictionary(raw.imageResolutionPrice, 'ImageResolutionPrice'), model);
        const task = own(syncDictionary(raw.taskBillingPricing, 'task_billing_pricing'), model);
        const discount = own(syncDictionary(raw.scheduledDiscount, 'scheduled_discount'), model);
        const plugins = syncDictionary(raw.pluginBillingExpr, 'plugin_billing_expr');
        const pluginPriceKey = taskPluginKey ? `${taskPluginKey}::${model}` : null;
        const pluginPrice =
            pluginPriceKey && Object.hasOwn(plugins, pluginPriceKey) ? plugins[pluginPriceKey] : undefined;
        if (pluginPrice === undefined && Object.keys(plugins).some((key) => key.endsWith(`::${model}`)))
            throw new Error('模型配置了渠道专属表达式，但当前渠道未提供对应价格');
        if (
            mode !== undefined &&
            !['standard', 'ratio', 'tiered_expr', 'image_resolution', 'per-second', 'per-request'].includes(
                String(mode),
            )
        )
            throw new Error(`暂不支持的计费方式：${String(mode)}`);
        let details: CatalogBillingDetails;
        let basis: SyncPriceResult['basis'] = 'token';
        if (
            isAigasSeedanceCallModel(model) ||
            taskPluginKey === AIGAS_SEEDANCE_CALL_PLUGIN_KEY ||
            group === AIGAS_SEEDANCE_CALL_GROUP
        ) {
            if (
                !isAigasSeedanceCallModel(model) ||
                taskPluginKey !== AIGAS_SEEDANCE_CALL_PLUGIN_KEY ||
                group !== AIGAS_SEEDANCE_CALL_GROUP ||
                groupRatio !== 1 ||
                catalogScheduledDiscount(raw.scheduledDiscount, model) ||
                groupTieredExpression(syncDictionary(raw.groupBillingExpr, 'group_billing_expr'), model, group)
            )
                throw new Error('按次视频仅允许独立插件、同名型号、固定分组倍率 1 且无折扣');
        }
        if (
            taskPluginKey === AIGAS_SEEDANCE_CALL_PLUGIN_KEY ||
            (taskPluginKey === AIGAS_AUDIO_PLUGIN_KEY && model === AIGAS_AUDIO_MODEL)
        ) {
            details = parseCatalogBillingDetails({
                version: 1,
                mode: 'media',
                unit: 'cny_per_request',
                default_price: pluginCallPrice(pluginPrice),
                resolution_prices: {},
            })!;
            basis = 'request';
        } else if (pluginPrice !== undefined) {
            details = parseCatalogBillingDetails({
                version: 1,
                mode: 'media',
                unit: 'cny_per_second',
                default_price: pluginSecondPrice(pluginPrice),
                resolution_prices: {},
            })!;
            basis = 'second';
        } else if (mode === 'tiered_expr') {
            const override = groupTieredExpression(
                syncDictionary(raw.groupBillingExpr, 'group_billing_expr'),
                model,
                group,
            );
            const expression = override ?? own(syncDictionary(raw.billingExpr, 'billing_expr'), model);
            if (typeof expression !== 'string' || !expression.trim()) throw new Error('阶梯计费表达式缺失');
            const imagePrice = groupImagePrice(override);
            if (imagePrice !== null) {
                details = parseCatalogBillingDetails({
                    version: 1,
                    mode: 'media',
                    unit: 'cny_per_image',
                    default_price: imagePrice,
                    resolution_prices: {},
                })!;
                basis = 'request';
            } else if (isImageResolutionExpression(expression)) {
                const { cells } = parseImageResolutionExpression(expression, model);
                details = parseCatalogBillingDetails({
                    version: 1,
                    mode: 'media',
                    unit: 'cny_per_image',
                    default_price: null,
                    resolution_prices: Object.fromEntries(cells.map((cell) => [cell.resolution, cell.price])),
                })!;
                basis = 'request';
            } else if (isTaskUsageExpression(expression)) {
                // Only the strict Seedance resolution × reference-video matrix is accepted; any
                // other task formula still fails here instead of being guessed.
                details = parseCatalogBillingDetails({
                    version: 1,
                    mode: 'video_token',
                    unit: 'cny_per_million_tokens',
                    cells: parseVideoTokenExpression(expression, model).cells,
                })!;
            } else if (/\bimg(?:_cr)?\b/.test(expression)) details = componentExpression(expression);
            else if (isTimeOfDayExpression(expression)) {
                // Only the strict peak/off-peak shape (weekday/hour in Asia/Shanghai, optional date range);
                // minute(), other zones or more than two tiers still fail here.
                const parsed = parseTimeTokenExpression(expression);
                details = parseCatalogBillingDetails({
                    version: 1,
                    mode: 'time_token',
                    unit: 'cny_per_million_tokens',
                    timezone: parsed.timezone,
                    window: parsed.window,
                    otherwise: parsed.otherwise,
                    schedule: parsed.schedule,
                    exceptions: parsed.exceptions,
                })!;
            } else {
                const parsed = parseCatalogTieredPricingExpression(expression);
                details = parseCatalogBillingDetails({
                    version: 1,
                    mode: 'tiered_token',
                    unit: 'cny_per_million_tokens',
                    semantics: 'whole_request',
                    tiers: parsed.tiers,
                    ...(parsed.request_multipliers.length ? { request_multipliers: parsed.request_multipliers } : {}),
                })!;
            }
        } else if (image !== undefined || mode === 'image_resolution') {
            const prices = syncDictionary(image ?? null, 'ImageResolutionPrice');
            if (
                !['1K', '2K', '4K'].every((key) => Object.hasOwn(prices, key)) ||
                Object.keys(prices).some((key) => !['1K', '2K', '4K'].includes(key))
            )
                throw new Error('图片分辨率价格必须包含 1K、2K、4K');
            details = parseCatalogBillingDetails({
                version: 1,
                mode: 'media',
                unit: 'cny_per_image',
                default_price: null,
                resolution_prices: prices,
            })!;
            basis = 'request';
        } else if (task !== undefined || mode === 'per-second' || mode === 'per-request') {
            const config = task === undefined ? null : syncDictionary(task, 'task_billing_pricing');
            const taskMode = config?.mode ?? mode;
            if (!['per-second', 'per-request'].includes(String(taskMode))) throw new Error('视频计费单位缺失');
            if (config && mode !== undefined && mode !== 'ratio' && mode !== taskMode)
                throw new Error('视频计费单位与价格配置不一致');
            const prices = syncDictionary(raw.modelPrice, 'ModelPrice');
            const defaultPrice = config ? (config.default_price ?? null) : (own(prices, model) ?? null);
            details = parseCatalogBillingDetails({
                version: 1,
                mode: 'media',
                unit: taskMode === 'per-second' ? 'cny_per_second' : 'cny_per_request',
                default_price: defaultPrice,
                resolution_prices: config?.resolution_prices ?? {},
            })!;
            basis = taskMode === 'per-second' ? 'second' : 'request';
        } else {
            return null;
        }
        if (discount !== undefined) {
            const scheduled = catalogScheduledDiscount(raw.scheduledDiscount, model);
            if (scheduled) details = parseCatalogBillingDetails({ ...details, scheduled_discount: scheduled })!;
        }
        if (!Number.isFinite(IMAGE_FX) || IMAGE_FX <= 0) throw new Error('价格换算配置无效');
        details = scaleCatalogBillingDetails(details, groupRatio * IMAGE_FX);
        const rates = primaryTokenRates(details);
        const input = rates ? Number(rates.input.toFixed(4)) : null;
        const output = rates ? Number(rates.output.toFixed(4)) : null;
        if (
            rates &&
            [input!, output!].some(
                (value, i) => value > 99_999_999.9999 || (value === 0 && rates[i ? 'output' : 'input'] > 0),
            )
        )
            throw new Error('阶梯首档价格超出目录范围或精度');
        return {
            basis,
            reason: null,
            price: {
                input_cny_per_1m: input,
                output_cny_per_1m: output,
                per_image_cny:
                    details.mode === 'media' && details.unit === 'cny_per_image' ? details.default_price : null,
                billing_details: details,
            },
        };
    } catch (error) {
        // No partial interpretation, expression evaluation, or fallback to obsolete scalar options.
        return {
            basis: null,
            price: null,
            reason: error instanceof Error ? `计费规则无法同步：${error.message}` : '计费规则无法同步',
        };
    }
}

export function syncModelModality(raw: RawSyncPrices, model: string, fallback: string): string {
    if (isAigasSeedanceCallModel(model)) return 'video';
    if (/^seed-audio(?:-|$)/i.test(model)) return 'audio';
    try {
        if (Object.hasOwn(syncDictionary(raw.imageResolutionPrice, 'ImageResolutionPrice'), model)) return 'image';
        if (Object.hasOwn(syncDictionary(raw.taskBillingPricing, 'task_billing_pricing'), model)) return 'video';
        const mode = own(syncDictionary(raw.billingMode, 'billing_mode'), model);
        if (mode === 'per-second' || /^video-|^wan-/i.test(model)) return 'video';
        if (mode === 'tiered_expr') {
            const expression = own(syncDictionary(raw.billingExpr, 'billing_expr'), model);
            if (isTaskUsageExpression(expression)) {
                parseVideoTokenExpression(expression as string, model);
                return 'video';
            }
        }
    } catch {
        /* The price reader reports invalid metadata and prevents publication. */
    }
    return fallback;
}
