import 'server-only';
import {
    AIGAS_SEEDANCE_CALL_GROUP,
    AIGAS_SEEDANCE_CALL_MODELS,
    isAigasSeedanceCallModel,
    isolatedSeedanceCallChannel,
} from '@/lib/aigas-seedance-call';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import {
    getModelPricingConfigs,
    getPricingPublishOptions,
    getPricingRuntimeModels,
    NewApiError,
    patchModelPricingConfigs,
    putPricingPublishOption,
    queryLogs,
    type NewApiModelPricingConfig,
} from '@/lib/newapi/client';
import { QUOTA_PER_USD } from '@/lib/newapi/quota-units';
import { parseCatalogBillingDetails } from '@/lib/models/catalog-pricing-details';
import { advancedSyncPrice } from '@/lib/newapi/catalog-sync-advanced';
import { syncPricesFromOptions } from '@/lib/newapi/catalog-sync-prices';
import { readNewApiSyncChannels, readNewApiSyncSource, type SyncChannel } from './newapi-sync-source';
import { promotePendingCatalogModels } from './newapi-sync';
import { completeImagePublication, prepareImagePublication, recoverImagePublication } from './image-price-publication';
import { assertPricingCatalogWritable, PricingPublishError } from './pricing-publish-lock';
import { assertGroupsUnmanaged } from '@/lib/pricing-rules/guards';
import { withCustomerPricingRebase } from '@/lib/customer-pricing/rebase';
import { fingerprint } from '@/lib/customer-pricing/math';
import {
    finishPartnerImagePricePublication,
    stagePartnerImagePricePublication,
} from '@/lib/partner/image-price-publication';
import { tenantForInsert } from './tenant-scope';
import { tierOrder } from './pricing-tiers';
import type { AdminPrincipal } from './auth';
import { parseLoggedBill, type LoggedBill } from './pricing-bill-check';
import { saveCostRulesInTransaction } from './pricing-cost-store';
import { assertLegacyMediaPricingWritable } from './classified-pricing-guard';
import { pricingCostConfigSchema } from './pricing-cost';
import {
    VideoQuoteError,
    computeVideoQuote,
    videoQuoteCostConfig,
    videoQuoteFromCostConfig,
    type VideoQuoteCell,
    type VideoQuoteInput,
    type VideoQuoteOfficialCell,
} from './pricing-video-quote';
import { groupTieredExpression } from './pricing-tiered-expression';
import { videoTokenKey } from './pricing-video-token-expression';
import {
    BASE_FX,
    EXPR_KEY,
    MODE_KEY,
    RATIO_UNIT,
    SimplePricingError,
    basePriceSchema,
    catalogDiffs,
    catalogMatches,
    customerPrice,
    groupRatioOf,
    modelOptionState,
    optionDict,
    round,
    planGroupRatioWrites,
    planModelWrites,
    planVideoTokenWrites,
    readBasePrice,
    hasStructuredMediaPrice,
    canConvertImageComponentPrice,
    hasTimeOfDayPrice,
    hasRequestRulePrice,
    sameNumber,
    unverifiedWrites,
    type BasePrice,
    type EditableBasePrice,
    type CatalogAmounts,
    type CatalogDiff,
    type OptionWrite,
} from './pricing-simple-core';

/**
 * Two-knob pricing (docs/PRICING-SIMPLIFY.md): one base price per upstream
 * model plus one GroupRatio per tier. Saves write new-api synchronously under
 * the shared pricing mutex, verify the readback, then snapshot CatalogPrice.
 */

export interface SimplePricingContext {
    admin: AdminPrincipal;
    ip: string | null;
    userAgent: string | null;
    imagePurchaseOverrides?: {
        tier: string;
        amounts: ReadonlyMap<string, number | null>;
        persist: (tx: Prisma.TransactionClient) => Promise<void>;
    };
}

export type CellStatus = 'ok' | 'mismatch' | 'missing' | 'unpriced' | 'no_ratio' | 'invalid';

export interface SimpleTier {
    id: string;
    key: string;
    display_name: string;
    newapi_group: string;
    ratio: number | null;
    /** 进货率 (¥ we pay per official $1); Portal-only, never billed. */
    purchase_rate: number | null;
    active_keys: number;
    customer_overrides: number;
    model_count: number;
    /** GroupRatio is compiled from sale rules; edit the unified sale ratio instead. */
    sale_rules_managed: boolean;
}

export interface SimpleCell {
    tier: string;
    upstream_model: string;
    status: CellStatus;
    pending?: boolean;
    issue?: 'channel_unavailable' | 'channel_mismatch' | 'formula';
    issue_detail?: string;
    catalog: CatalogAmounts | null;
    expected: CatalogAmounts | null;
    /** Only for status 'mismatch': which fields differ. */
    diffs: CatalogDiff[];
}

export interface SimpleCatalogModel {
    id: string;
    slug: string;
    display_name: string;
    vendor: string;
    modality: string;
    cells: SimpleCell[];
}

export interface SimpleUpstreamModel {
    name: string;
    base: BasePrice | null;
    base_by_tier?: Record<string, BasePrice>;
    error: string | null;
    read_only?: boolean;
    /** Why `read_only`: structured image/video pricing, time-of-day, or request-rule pricing kept in new-api. */
    read_only_kind?: 'media' | 'time_of_day' | 'request_rule' | 'plugin';
    /** Optimistic-lock token for save_model. */
    state: string;
    /** new-api forces output = input × this ratio for token pricing. */
    locked_completion: number | null;
    /** new-api rules that also change the charge and are not edited here. */
    notes: string[];
    used_by: Array<{ model_id: string; slug: string; display_name: string; modality: string; tier: string }>;
    /** Only for video-token models: the official-price discount quote. */
    video_quote?: SimpleVideoQuote;
}

/** One video-token model's quote: stored official prices and discounts, or an empty draft. */
export interface SimpleVideoQuote {
    model_id: string;
    tier: string;
    tier_name: string;
    newapi_group: string;
    group_ratio: number | null;
    /** The stored Portal quote (official prices, buy and sell discount), if any. */
    rule: { id: string; revision: number; quote: VideoQuoteInput | null; updated_at: string } | null;
    /** Always null when no quote is stored: official prices must be checked and entered manually. */
    prefill: VideoQuoteOfficialCell[] | null;
    /** True when the stored quote no longer produces the live coefficients. */
    drift: boolean;
    customer_overrides: number;
    sale_rules_managed: boolean;
    notes: string[];
}

export interface SimpleVideoQuotePreview {
    unchanged: boolean;
    tier: string;
    group_ratio: number;
    cells: Array<VideoQuoteCell & { current_coefficient: number; current_actual: number }>;
    warnings: string[];
}

export interface SimplePricingView {
    units: { base_fx: number; ratio_unit: number; quota_per_usd: number };
    tiers: SimpleTier[];
    models: SimpleCatalogModel[];
    upstream_models: SimpleUpstreamModel[];
}

type CatalogRow = Awaited<ReturnType<typeof loadCatalog>>['models'][number];

async function loadCatalog(tenantId: string, db: Prisma.TransactionClient | typeof prisma = prisma) {
    const now = new Date();
    const [groups, models] = await Promise.all([
        db.channelGroup.findMany({
            where: { tenant_id: tenantId, enabled: true },
            select: {
                id: true,
                key: true,
                display_name: true,
                newapi_group: true,
                newapi_channel_ids: true,
                billing_unit: true,
                tier_level: true,
                purchase_rate: true,
                partner_call_base_cny: true,
            },
        }),
        db.catalogModel.findMany({
            where: { tenant_id: tenantId, archived: false, OR: [{ enabled: true }, { pricing_draft: true }] },
            orderBy: [{ sort_order: 'asc' }, { slug: 'asc' }],
            select: {
                id: true,
                slug: true,
                display_name: true,
                vendor: true,
                modality: true,
                upstream_map: true,
                pending_upstream_map: true,
                prices: {
                    where: { effective_from: { lte: now } },
                    orderBy: [{ effective_from: 'desc' }, { id: 'desc' }],
                    select: {
                        tier: true,
                        input_cny_per_1m: true,
                        output_cny_per_1m: true,
                        per_image_cny: true,
                        billing_details: true,
                        cost_cny_per_1m: true,
                    },
                },
            },
        }),
    ]);
    groups.sort(
        (a, b) => tierOrder(a.key) - tierOrder(b.key) || a.tier_level - b.tier_level || a.key.localeCompare(b.key),
    );
    return { groups, models };
}

const num = (value: unknown) => (value === null || value === undefined ? null : Number(value));

function latestCatalog(model: CatalogRow, tier: string) {
    const row = model.prices.find((price) => price.tier === tier);
    if (!row) return null;
    let details = null;
    try {
        details = parseCatalogBillingDetails(row.billing_details);
    } catch {
        details = null;
    }
    return {
        amounts: {
            input_cny_per_1m: num(row.input_cny_per_1m),
            output_cny_per_1m: num(row.output_cny_per_1m),
            per_image_cny: num(row.per_image_cny),
            billing_details: details,
        } satisfies CatalogAmounts,
        cost: num(row.cost_cny_per_1m),
    };
}

type PricingMapping = { tier: string; upstream_model: string; channel_id: number | null; pending: boolean };
type MappingFilter = (cell: { tier: string; upstream_model: string }) => boolean;

/** An active mapping takes precedence over a draft for the same tier. */
function mappings(model: CatalogRow, tierKeys: Set<string>, includePending = true): PricingMapping[] {
    const raw = model.upstream_map;
    const active = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const pending = model.pending_upstream_map;
    const map =
        includePending && pending && typeof pending === 'object' && !Array.isArray(pending)
            ? { ...pending, ...active }
            : active;
    return Object.entries(map as Record<string, unknown>).flatMap(([tier, entry]) => {
        if (!tierKeys.has(tier) || !entry || typeof entry !== 'object') return [];
        const { upstream_model: name, channel_id } = entry as { upstream_model?: unknown; channel_id?: unknown };
        if (typeof name !== 'string' || !name.trim()) return [];
        return [
            {
                tier,
                upstream_model: name,
                channel_id: typeof channel_id === 'number' ? channel_id : null,
                pending: !Object.hasOwn(active, tier),
            },
        ];
    });
}

type PricingCatalog = Awaited<ReturnType<typeof loadCatalog>>;
type PluginContext = { models: Set<string>; channels: SyncChannel[] | null };

async function pluginContext(
    catalog: PricingCatalog,
    options: Record<string, unknown>,
    filter?: MappingFilter,
): Promise<PluginContext> {
    const models = new Set<string>(AIGAS_SEEDANCE_CALL_MODELS);
    let expressions: Record<string, unknown>;
    try {
        expressions = optionDict(options, 'billing_setting.plugin_billing_expr', true);
    } catch {
        // advancedSyncPrice will report the malformed dictionary on each affected row.
        return { models, channels: null };
    }
    for (const key of Object.keys(expressions)) {
        const separator = key.indexOf('::');
        if (separator > 0) models.add(key.slice(separator + 2));
    }
    const tiers = new Set(catalog.groups.map((group) => group.key));
    const needed =
        models.size > 0 &&
        catalog.models.some((model) =>
            mappings(model, tiers).some((row) => models.has(row.upstream_model) && (!filter || filter(row))),
        );
    // A failed channel read must not substitute a global ModelPrice for a plugin tariff.
    const channels = needed ? await readNewApiSyncChannels().catch(() => null) : null;
    return { models, channels };
}

function safeBase(options: Record<string, unknown>, name: string): { base: BasePrice | null; error: string | null } {
    try {
        return { base: readBasePrice(options, name), error: null };
    } catch (error) {
        return { base: null, error: error instanceof Error ? error.message : '计费配置无法解析。' };
    }
}

function notesFor(options: Record<string, unknown>, name: string): string[] {
    const notes: string[] = [];
    if (Object.hasOwn(optionDict(options, 'ImageResolutionPrice', true), name))
        notes.push('new-api 另配了按分辨率计价，实际扣费以分辨率价为准。');
    const discount = optionDict(options, 'billing_setting.scheduled_discount', true)[name];
    if (discount && typeof discount === 'object' && (discount as { enabled?: unknown }).enabled === true)
        notes.push('new-api 对该模型开启了限时折扣，实际扣费会低于这里显示的价格。');
    return notes;
}

function expectedFor(
    options: Record<string, unknown>,
    mapping: PricingMapping,
    group: PricingCatalog['groups'][number],
    plugins: PluginContext,
): Pick<SimpleCell, 'status' | 'expected' | 'issue' | 'issue_detail'> {
    const name = mapping.upstream_model;
    const ratio = groupRatioOf(options, group.newapi_group);
    let plugin: string | undefined;
    if (plugins.models.has(name)) {
        if (ratio === null) return { status: 'no_ratio', expected: null };
        if (!plugins.channels)
            return {
                status: 'invalid',
                expected: null,
                issue: 'channel_unavailable',
                issue_detail: '无法读取 new-api 渠道列表，不能确认该模型使用的专属计费公式。',
            };
        const routes = plugins.channels.filter(
            (channel) =>
                channel.status === 1 && channel.groups.includes(group.newapi_group) && channel.models.includes(name),
        );
        if (
            routes.length !== 1 ||
            (isAigasSeedanceCallModel(name) &&
                (group.billing_unit !== 'call' ||
                    group.newapi_channel_ids.length !== 1 ||
                    isolatedSeedanceCallChannel(plugins.channels)?.id !== routes[0].id)) ||
            routes[0].id !== mapping.channel_id ||
            !group.newapi_channel_ids.includes(routes[0].id) ||
            typeof routes[0].taskPluginKey !== 'string' ||
            routes[0].taskPluginKey.length === 0
        )
            return {
                status: 'invalid',
                expected: null,
                issue: 'channel_mismatch',
                issue_detail: '无法将模型唯一对应到已启用且登记的任务插件渠道。',
            };
        plugin = routes[0].taskPluginKey;
    }
    if (ratio !== null) {
        const advanced = advancedSyncPrice(syncPricesFromOptions(options), name, ratio, plugin, group.newapi_group);
        if (advanced)
            return advanced.price
                ? {
                      status: 'ok',
                      expected: { ...advanced.price, billing_details: advanced.price.billing_details ?? null },
                  }
                : {
                      status: 'invalid',
                      expected: null,
                      issue: 'formula',
                      issue_detail: advanced.reason ?? '计费公式无法解析。',
                  };
    }
    const { base, error } = safeBase(options, name);
    if (error) return { status: 'invalid', expected: null, issue: 'formula', issue_detail: error };
    if (!base) return { status: 'unpriced' as const, expected: null };
    if (ratio === null) return { status: 'no_ratio' as const, expected: null };
    return { status: 'ok' as const, expected: customerPrice(base, ratio) };
}

function buildView(
    catalog: PricingCatalog,
    options: Record<string, unknown>,
    counts: { keys: Map<string, number>; overrides: Map<string, number>; managed: Set<string> },
    plugins: PluginContext,
): SimplePricingView {
    const tierKeys = new Set(catalog.groups.map((group) => group.key));
    const groupByKey = new Map(catalog.groups.map((group) => [group.key, group]));
    const groupExpressions = optionDict(options, 'llmroute_pricing.group_billing_expr', true);
    const upstream = new Map<string, SimpleUpstreamModel>();
    const modelCount = new Map<string, number>();
    const models = catalog.models.map((model): SimpleCatalogModel => {
        const cells = mappings(model, tierKeys)
            .sort((a, b) => tierOrder(a.tier) - tierOrder(b.tier) || a.tier.localeCompare(b.tier))
            .map((mapping): SimpleCell => {
                const { tier, upstream_model } = mapping;
                modelCount.set(tier, (modelCount.get(tier) ?? 0) + 1);
                let entry = upstream.get(upstream_model);
                if (!entry) {
                    const { base, error } = safeBase(options, upstream_model);
                    const convertibleImage =
                        model.modality === 'image' && canConvertImageComponentPrice(options, upstream_model);
                    const meta = optionDict(options, 'CompletionRatioMeta', true)[upstream_model] as
                        { ratio?: unknown; locked?: unknown } | undefined;
                    entry = {
                        name: upstream_model,
                        base,
                        error: convertibleImage ? null : error,
                        read_only:
                            (hasStructuredMediaPrice(options, upstream_model) &&
                                !(
                                    model.modality === 'image' && canConvertImageComponentPrice(options, upstream_model)
                                )) ||
                            hasTimeOfDayPrice(options, upstream_model) ||
                            hasRequestRulePrice(options, upstream_model),
                        read_only_kind: hasTimeOfDayPrice(options, upstream_model)
                            ? 'time_of_day'
                            : hasRequestRulePrice(options, upstream_model)
                              ? 'request_rule'
                              : hasStructuredMediaPrice(options, upstream_model)
                                ? 'media'
                                : undefined,
                        state: modelOptionState(options, upstream_model),
                        locked_completion: meta?.locked === true && typeof meta.ratio === 'number' ? meta.ratio : null,
                        notes: [
                            ...notesFor(options, upstream_model),
                            ...(convertibleImage ? ['当前按 Token 计费，可切换为图片分辨率按次计费。'] : []),
                        ],
                        used_by: [],
                    };
                    if (plugins.models.has(upstream_model)) {
                        entry.base = null;
                        entry.read_only = true;
                        entry.read_only_kind = 'plugin';
                        entry.error = '此模型使用渠道专属公式，请在统一定价中查看和维护对应规格。';
                    }
                    upstream.set(upstream_model, entry);
                }
                const group = groupByKey.get(tier)!;
                if (
                    (entry.base?.mode === 'tiered' || entry.read_only_kind === 'media') &&
                    groupTieredExpression(groupExpressions, upstream_model, group.newapi_group)
                ) {
                    const effective = readBasePrice(options, upstream_model, group.newapi_group);
                    if (effective) {
                        entry.base_by_tier ??= {};
                        entry.base_by_tier[tier] = effective;
                    }
                }
                entry.used_by.push({
                    model_id: model.id,
                    slug: model.slug,
                    display_name: model.display_name,
                    modality: model.modality,
                    tier,
                });
                const current = latestCatalog(model, tier)?.amounts ?? null;
                const { status, expected, issue, issue_detail } = expectedFor(options, mapping, group, plugins);
                const diffs = status === 'ok' && current ? catalogDiffs(current, expected!) : [];
                return {
                    tier,
                    upstream_model,
                    ...(mapping.pending && { pending: true }),
                    ...(issue && { issue }),
                    ...(issue_detail && { issue_detail }),
                    status: status !== 'ok' ? status : !current ? 'missing' : diffs.length === 0 ? 'ok' : 'mismatch',
                    catalog: current,
                    expected,
                    diffs,
                };
            });
        return {
            id: model.id,
            slug: model.slug,
            display_name: model.display_name,
            vendor: model.vendor,
            modality: model.modality,
            cells,
        };
    });
    return {
        units: { base_fx: BASE_FX, ratio_unit: RATIO_UNIT, quota_per_usd: QUOTA_PER_USD },
        tiers: catalog.groups.map((group) => ({
            id: group.id,
            key: group.key,
            display_name: group.display_name,
            newapi_group: group.newapi_group,
            ratio: groupRatioOf(options, group.newapi_group),
            purchase_rate: num(group.purchase_rate),
            active_keys: counts.keys.get(group.key) ?? 0,
            customer_overrides: counts.overrides.get(group.key) ?? 0,
            model_count: modelCount.get(group.key) ?? 0,
            sale_rules_managed: counts.managed.has(group.newapi_group),
        })),
        models,
        upstream_models: [...upstream.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
}

async function loadCounts(tenantId: string) {
    const [keys, overrides, managed] = await Promise.all([
        prisma.newApiToken.groupBy({
            by: ['tier'],
            where: { status: 'active', user: { tenant_id: tenantId } },
            _count: { _all: true },
        }),
        prisma.userTierMultiplier.groupBy({
            by: ['tier_key'],
            where: { enabled: true, user: { tenant_id: tenantId } },
            _count: { _all: true },
        }),
        prisma.pricingBillingGroup.findMany({
            where: { unified_sale_ratio: { not: null } },
            select: { newapi_group: true },
        }),
    ]);
    return {
        keys: new Map(keys.map((row) => [row.tier, row._count._all])),
        overrides: new Map(overrides.map((row) => [row.tier_key, row._count._all])),
        managed: new Set(managed.map((row) => row.newapi_group)),
    };
}

export async function loadSimplePricing(admin: AdminPrincipal): Promise<SimplePricingView> {
    const tenantId = tenantForInsert(admin);
    const [catalog, options, counts] = await Promise.all([
        loadCatalog(tenantId),
        getPricingPublishOptions(),
        loadCounts(tenantId),
    ]);
    const view = buildView(catalog, options, counts, await pluginContext(catalog, options));
    const imageModels = view.upstream_models.filter((model) => model.used_by.some((use) => use.modality === 'image'));
    const configs = imageModels.length ? await getModelPricingConfigs(imageModels.map((model) => model.name)) : [];
    for (const model of imageModels) {
        const config = configs.find((item) => item.model_name === model.name)!;
        model.state = imagePricingState(options, model.name, config.version);
    }
    await attachVideoQuotes(view, catalog, options, counts);
    return view;
}

// ── video-token quotes (official price × discount) ──

type CostRuleRow = { id: string; model_id: string; tier: string; revision: number; config: unknown; updated_at: Date };

function storedQuote(rule: CostRuleRow | undefined, model?: string) {
    if (!rule) return null;
    const parsed = pricingCostConfigSchema.safeParse(rule.config);
    return {
        id: rule.id,
        revision: rule.revision,
        quote: parsed.success ? videoQuoteFromCostConfig(parsed.data, model) : null,
        updated_at: rule.updated_at.toISOString(),
    };
}

/** A discount quote prices one catalog model in one tier; a shared upstream name has no single ratio. */
function planVideoQuote(
    catalog: Awaited<ReturnType<typeof loadCatalog>>,
    options: Record<string, unknown>,
    name: string,
    input: VideoQuoteInput,
) {
    const tierKeys = new Set(catalog.groups.map((group) => group.key));
    const uses = catalog.models.flatMap((model) =>
        mappings(model, tierKeys)
            .filter((mapping) => mapping.upstream_model === name)
            .map((mapping) => ({ model, tier: mapping.tier })),
    );
    if (!uses.length)
        throw new SimplePricingError('pricing_model_not_found', `没有启用的模型在启用档次上映射到「${name}」。`, 404);
    if (uses.length !== 1)
        throw new SimplePricingError(
            'pricing_video_quote_shared',
            `「${name}」被 ${uses.length} 个模型或档次使用，按官方价折扣定价只支持一个档次。`,
        );
    const { model, tier } = uses[0];
    const group = catalog.groups.find((row) => row.key === tier)!;
    const base = safeBase(options, name);
    if (base.error) throw new SimplePricingError('pricing_video_token_invalid', base.error);
    if (base.base?.mode !== 'video_token')
        throw new SimplePricingError('pricing_video_token_invalid', '该模型不是按分辨率和参考视频计价，请刷新。');
    const ratio = groupRatioOf(options, group.newapi_group);
    if (ratio === null)
        throw new SimplePricingError('pricing_no_ratio', `new-api 分组「${group.newapi_group}」没有分组倍率。`);
    const cells = quoteOrError(input, ratio, name);
    let writes: OptionWrite[];
    try {
        writes = planVideoTokenWrites(
            options,
            name,
            cells.map((cell) => ({
                resolution: cell.resolution,
                video_input: cell.video_input,
                price: cell.coefficient,
            })),
        );
    } catch (error) {
        if (error instanceof SimplePricingError) throw error;
        throw new SimplePricingError(
            'pricing_video_token_invalid',
            error instanceof Error ? error.message : '视频计费公式无法改写。',
        );
    }
    return { model, tier, group, ratio, current: base.base, cells, writes };
}

function quoteOrError(input: VideoQuoteInput, groupRatio: number, model: string): VideoQuoteCell[] {
    try {
        return computeVideoQuote(input, BASE_FX, groupRatio, model);
    } catch (error) {
        if (error instanceof VideoQuoteError)
            throw new SimplePricingError('pricing_video_quote_invalid', error.message, 400);
        throw error;
    }
}

async function attachVideoQuotes(
    view: SimplePricingView,
    catalog: Awaited<ReturnType<typeof loadCatalog>>,
    options: Record<string, unknown>,
    counts: Awaited<ReturnType<typeof loadCounts>>,
) {
    const videos = view.upstream_models.filter((model) => model.base?.mode === 'video_token');
    if (!videos.length) return;
    const rules: CostRuleRow[] = await prisma.pricingCostRule.findMany({
        where: { model_id: { in: [...new Set(videos.flatMap((model) => model.used_by.map((use) => use.model_id)))] } },
        select: { id: true, model_id: true, tier: true, revision: true, config: true, updated_at: true },
    });
    for (const model of videos) {
        const use = model.used_by[0];
        const group = catalog.groups.find((row) => row.key === use.tier)!;
        const ratio = groupRatioOf(options, group.newapi_group);
        const rule = storedQuote(
            rules.find((row) => row.model_id === use.model_id && row.tier === use.tier),
            model.name,
        );
        const notes: string[] = [];
        if (model.used_by.length !== 1)
            notes.push(`被 ${model.used_by.length} 个模型或档次使用，按官方价折扣定价只支持一个档次。`);
        if (rule && !rule.quote) notes.push('已保存的成本资料不是按 token 计价的视频报价，保存后会被替换。');
        let drift = false;
        if (rule?.quote && ratio !== null && model.base?.mode === 'video_token') {
            const live = new Map(model.base.cells.map((cell) => [videoTokenKey(cell), cell.price]));
            try {
                drift = computeVideoQuote(rule.quote, BASE_FX, ratio, model.name).some(
                    (cell) => live.get(videoTokenKey(cell)) !== cell.coefficient,
                );
            } catch {
                drift = true;
            }
        }
        model.video_quote = {
            model_id: use.model_id,
            tier: use.tier,
            tier_name: group.display_name,
            newapi_group: group.newapi_group,
            group_ratio: ratio,
            rule,
            // The repository's historical Seedance table is a manual snapshot, not a live
            // official source. Never prefill a new quote from it: the operator must verify the
            // current upstream rate before the first save, otherwise the configured discount
            // would turn an unverified number into a customer-facing price.
            prefill: null,
            drift,
            customer_overrides: counts.overrides.get(use.tier) ?? 0,
            sale_rules_managed: counts.managed.has(group.newapi_group),
            notes,
        };
    }
}

// ── previews ──

export interface PreviewRow {
    model_id: string;
    slug: string;
    display_name: string;
    tier: string;
    before: CatalogAmounts | null;
    after: CatalogAmounts | null;
}

export interface SimplePreview {
    unchanged: boolean;
    writes: Array<{ key: string; entry: string; before: unknown; after: unknown }>;
    rows: PreviewRow[];
    warnings: string[];
}

function applyWrites(options: Record<string, unknown>, writes: OptionWrite[]): Record<string, unknown> {
    const next = { ...options };
    for (const write of writes) next[write.key] = write.value;
    return next;
}

function describeWrites(options: Record<string, unknown>, writes: OptionWrite[]): SimplePreview['writes'] {
    return writes.map((write) => {
        const dict = optionDict(options, write.key, true);
        return {
            key: write.key,
            entry: write.entry,
            before: Object.hasOwn(dict, write.entry) ? dict[write.entry] : null,
            after: write.target ?? null,
        };
    });
}

async function previewRows(
    catalog: PricingCatalog,
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    filter: MappingFilter,
): Promise<PreviewRow[]> {
    const plugins = await pluginContext(catalog, before, filter);
    const tierKeys = new Set(catalog.groups.map((group) => group.key));
    const groupByKey = new Map(catalog.groups.map((group) => [group.key, group]));
    return catalog.models.flatMap((model) =>
        mappings(model, tierKeys)
            .filter(filter)
            .map((mapping) => {
                const { tier } = mapping;
                const group = groupByKey.get(tier)!;
                return {
                    model_id: model.id,
                    slug: model.slug,
                    display_name: model.display_name,
                    tier,
                    before: expectedFor(before, mapping, group, plugins).expected,
                    after: expectedFor(after, mapping, group, plugins).expected,
                };
            }),
    );
}

function tierGroup(catalog: Awaited<ReturnType<typeof loadCatalog>>, groupId: string) {
    const group = catalog.groups.find((row) => row.id === groupId);
    if (!group) throw new SimplePricingError('pricing_tier_not_found', '档次不存在或已停用。', 404);
    return group;
}

function assertTierRatioEditable(group: { newapi_group: string; partner_call_base_cny?: unknown }, ratio: number) {
    if (group.newapi_group === AIGAS_SEEDANCE_CALL_GROUP && ratio !== 1)
        throw new PricingPublishError(
            'pricing_fixed_call_ratio',
            'SD特惠-按次分组倍率固定为 1，请逐型号设置按次售价。',
            400,
        );
    if (group.partner_call_base_cny != null && ratio !== 1)
        throw new PricingPublishError(
            'pricing_fixed_call_ratio',
            '按次音频分组倍率固定为 1，请在按次计费中修改主站售价。',
            400,
        );
}

function modelUsers(catalog: Awaited<ReturnType<typeof loadCatalog>>, name: string) {
    if (isAigasSeedanceCallModel(name))
        throw new SimplePricingError('pricing_plugin_only', '此视频型号只能在按次计费中设置售价。', 400);
    const tierKeys = new Set(catalog.groups.map((group) => group.key));
    const users = catalog.models.filter((model) =>
        mappings(model, tierKeys).some((mapping) => mapping.upstream_model === name),
    );
    if (!users.length)
        throw new SimplePricingError('pricing_model_not_found', `没有启用的模型在启用档次上映射到「${name}」。`, 404);
    return users;
}

async function assertLegacyModelWritable(
    tx: Prisma.TransactionClient,
    catalog: Awaited<ReturnType<typeof loadCatalog>>,
    name: string,
    options: Record<string, unknown>,
    next: EditableBasePrice,
) {
    const users = modelUsers(catalog, name);
    const tierKeys = new Set(catalog.groups.map((group) => group.key));
    const tiers = users.flatMap((model) =>
        mappings(model, tierKeys)
            .filter((mapping) => mapping.upstream_model === name)
            .map(({ tier }) => tier),
    );
    const before = safeBase(options, name).base;
    const units = [before, next].flatMap((base) => {
        if (base?.mode === 'video_token') return ['million_tokens'];
        if (base?.mode === 'image_resolution') return ['image'];
        if (base?.mode === 'per_call') return users.map(({ modality }) => (modality === 'image' ? 'image' : 'call'));
        return [];
    });
    await assertLegacyMediaPricingWritable(tx, {
        tiers: [...new Set(tiers)],
        modelIds: users.map(({ id }) => id),
        units: [...new Set(units)],
    });
}

export async function previewTier(admin: AdminPrincipal, groupId: string, ratio: number): Promise<SimplePreview> {
    const tenantId = tenantForInsert(admin);
    const [catalog, options, counts] = await Promise.all([
        loadCatalog(tenantId),
        getPricingPublishOptions(),
        loadCounts(tenantId),
    ]);
    const group = tierGroup(catalog, groupId);
    assertTierRatioEditable(group, ratio);
    if (counts.managed.has(group.newapi_group)) await assertGroupsUnmanaged(prisma, [group.newapi_group]);
    const writes = planGroupRatioWrites(options, group.newapi_group, ratio);
    const after = applyWrites(options, writes);
    const warnings: string[] = [];
    const overrides = counts.overrides.get(group.key) ?? 0;
    if (overrides) warnings.push(`${overrides} 位客户在该档次有专属倍率，他们按专属倍率计费，不受这次修改影响。`);
    const shared = catalog.groups.filter((row) => row.newapi_group === group.newapi_group && row.id !== group.id);
    if (shared.length)
        warnings.push(
            `new-api 分组「${group.newapi_group}」同时被档次 ${shared.map((row) => row.key).join('、')} 使用，它们会一起变价。`,
        );
    return {
        unchanged: writes.length === 0,
        writes: describeWrites(options, writes),
        rows: await previewRows(catalog, options, after, ({ tier }) =>
            [group, ...shared].some((row) => row.key === tier),
        ),
        warnings,
    };
}

export async function previewModel(
    admin: AdminPrincipal,
    name: string,
    base: EditableBasePrice,
): Promise<SimplePreview> {
    const tenantId = tenantForInsert(admin);
    const [catalog, options] = await Promise.all([loadCatalog(tenantId), getPricingPublishOptions()]);
    const users = modelUsers(catalog, name);
    const parsed = basePriceSchema.parse(base);
    if (parsed.mode === 'image_resolution' && users.some((model) => model.modality !== 'image'))
        throw new SimplePricingError('pricing_image_modality', '按分辨率计价只能用于图片模型。', 400);
    const writes = planModelWrites(options, name, parsed);
    const after = applyWrites(options, writes);
    return {
        unchanged: writes.length === 0,
        writes: describeWrites(options, writes),
        rows: await previewRows(catalog, options, after, ({ upstream_model }) => upstream_model === name),
        warnings: notesFor(options, name),
    };
}

// ── saves ──

const TX_OPTIONS = { timeout: 120_000, maxWait: 5_000 };
const WRITE_DEADLINE_MS = 90_000;

function imagePricingState(options: Record<string, unknown>, name: string, version: string): string {
    return JSON.stringify({ options: modelOptionState(options, name), version });
}

async function readModelConfig(name: string): Promise<NewApiModelPricingConfig> {
    return (await getModelPricingConfigs([name]))[0];
}

/** The per-model PATCH compares the complete saved configuration's version.
 * Retain fields outside the pricing form and never overwrite other models.
 */
function atomicImageWriter(initial: NewApiModelPricingConfig, initialOptions: Record<string, unknown>) {
    let confirmed = initial;
    let attempted: Record<string, unknown> | null = null;
    const name = initial.model_name;
    async function assertCurrent() {
        const current = await readModelConfig(name);
        if (current.version !== confirmed.version || fingerprint(current.pricing) !== fingerprint(confirmed.pricing))
            throw new PricingPublishError('pricing_stale', 'new-api 模型计费配置已变化，请刷新后重试。');
        return current;
    }
    async function patch(current: NewApiModelPricingConfig, pricing: Record<string, unknown>) {
        if (fingerprint(current.pricing) === fingerprint(pricing)) return current;
        attempted = pricing;
        try {
            await patchModelPricingConfigs([{ model_name: name, expected_version: current.version, pricing }]);
        } catch (error) {
            if (error instanceof NewApiError && error.status === 409)
                throw new PricingPublishError('pricing_stale', 'new-api 模型计费配置已变化，请刷新后重试。');
            if (error instanceof NewApiError && error.status >= 400 && error.status < 500 && error.status !== 408)
                throw new PricingPublishError(
                    'pricing_write_failed',
                    'new-api 拒绝保存图片计费规则，请刷新后核对。',
                    502,
                );
            // A lost acknowledgement may arrive after the new-api transaction commits.
        }
        const saved = await readModelConfig(name);
        if (fingerprint(saved.pricing) !== fingerprint(pricing))
            throw new PricingPublishError('pricing_verify_failed', 'new-api 图片计费配置回读不一致，请刷新核对。', 502);
        confirmed = saved;
        return saved;
    }
    return {
        async write(writes: OptionWrite[]) {
            const current = await assertCurrent();
            const pricing = { ...current.pricing };
            for (const write of writes) {
                if (write.entry !== name) throw new Error('Unexpected image pricing edit');
                if (write.target === undefined) delete pricing[write.key];
                else pricing[write.key] = write.target;
            }
            await patch(current, pricing);
            const readback = await getPricingPublishOptions();
            if (unverifiedWrites(readback, writes).length)
                throw new PricingPublishError(
                    'pricing_verify_failed',
                    'new-api 运行计费配置与图片售价回读不一致。',
                    502,
                );
            return readback;
        },
        async restore() {
            if (!attempted) return;
            try {
                const live = await readModelConfig(name);
                const initialFingerprint = fingerprint(initial.pricing);
                if (fingerprint(live.pricing) !== initialFingerprint) {
                    // Retain independent changes made after publication. Restore
                    // only a configuration verified to be from this operation.
                    if (fingerprint(live.pricing) !== fingerprint(attempted)) throw new Error('configuration changed');
                    await patch(live, initial.pricing);
                }
                const restored = await readModelConfig(name);
                if (
                    fingerprint(restored.pricing) !== initialFingerprint ||
                    modelOptionState(await getPricingPublishOptions(), name) !== modelOptionState(initialOptions, name)
                )
                    throw new Error('rollback mismatch');
            } catch {
                throw new PricingPublishError(
                    'pricing_image_unconfirmed',
                    '图片改价状态待核对，无法确认原价已恢复，请核对 new-api 和代理定价。',
                    502,
                );
            }
        },
    };
}

function toPricingError(error: unknown): never {
    if (error instanceof SimplePricingError) throw new PricingPublishError(error.code, error.message, error.status);
    throw error;
}

/** Write options in order, then read back. A partial failure leaves new-api billable (see plan ordering). */
async function writeAndVerifyRaw(writes: OptionWrite[]): Promise<Record<string, unknown>> {
    const deadline = Date.now() + WRITE_DEADLINE_MS;
    const done: string[] = [];
    for (const write of writes) {
        if (Date.now() > deadline)
            throw new PricingPublishError(
                'pricing_write_timeout',
                `写入超时，已写入:${done.join('、') || '无'}。请刷新核对后重试。`,
            );
        try {
            await putPricingPublishOption(write.key, JSON.stringify(write.value));
        } catch {
            throw new PricingPublishError(
                'pricing_write_failed',
                `写入 new-api 的 ${write.key} 失败，已写入:${done.join('、') || '无'}。请刷新核对后重试。`,
                502,
            );
        }
        done.push(write.key);
    }
    const readback = await getPricingPublishOptions();
    const failed = unverifiedWrites(readback, writes);
    if (failed.length)
        throw new PricingPublishError(
            'pricing_verify_failed',
            `new-api 回读与写入不一致:${failed.join('、')}。请刷新核对。`,
            502,
        );
    return readback;
}

/** Rewrite stale CatalogPrice snapshots from what new-api bills now. Shared with the sale-rule publisher. */
export async function snapshotCatalog(
    tx: Prisma.TransactionClient,
    tenantId: string,
    options: Record<string, unknown>,
    createdBy: string | null,
    filter: MappingFilter,
): Promise<number> {
    const catalog = await loadCatalog(tenantId, tx);
    const plugins = await pluginContext(catalog, options, filter);
    const tierKeys = new Set(catalog.groups.map((group) => group.key));
    const groupByKey = new Map(catalog.groups.map((group) => [group.key, group]));
    const now = new Date();
    let written = 0;
    for (const model of catalog.models) {
        for (const mapping of mappings(model, tierKeys, false)) {
            if (!filter(mapping)) continue;
            const { expected } = expectedFor(options, mapping, groupByKey.get(mapping.tier)!, plugins);
            if (!expected) continue;
            const current = latestCatalog(model, mapping.tier);
            if (current && catalogMatches(current.amounts, expected)) continue;
            await tx.catalogPrice.create({
                data: {
                    model_id: model.id,
                    tier: mapping.tier,
                    input_cny_per_1m: expected.input_cny_per_1m,
                    output_cny_per_1m: expected.output_cny_per_1m,
                    per_image_cny: expected.per_image_cny,
                    ...(expected.billing_details
                        ? { billing_details: expected.billing_details as unknown as Prisma.InputJsonValue }
                        : {}),
                    cost_cny_per_1m: current?.cost ?? null,
                    effective_from: now,
                    created_by: createdBy,
                },
            });
            written += 1;
        }
    }
    return written;
}

async function audit(
    tx: Prisma.TransactionClient,
    context: SimplePricingContext,
    action: string,
    target: string,
    params: unknown,
) {
    const json = JSON.stringify(params);
    await tx.adminAuditLog.create({
        data: {
            admin_user_id: context.admin.user?.id ?? null,
            admin_email: context.admin.user?.email ?? null,
            level: context.admin.viaBreakGlass ? 'break_glass' : 'super',
            action,
            method: 'POST',
            path: '/api/admin/pricing/simple',
            target: target.slice(0, 200),
            params: json.length > 8_000 ? `${json.slice(0, 8_000)}…` : json,
            client_ip: context.ip,
            user_agent: context.userAgent?.slice(0, 500) ?? null,
        },
    });
}

export interface SaveResult {
    unchanged: boolean;
    written_keys: string[];
    catalog_rows: number;
    partner_sync_pending?: number;
    pending_catalog_mappings?: number;
}

export async function saveTier(
    context: SimplePricingContext,
    groupId: string,
    ratio: number,
    expectedRatio: number | null,
): Promise<SaveResult> {
    const tenantId = tenantForInsert(context.admin);
    return prisma.$transaction(async (tx) => {
        await assertPricingCatalogWritable(tx);
        const [catalog, options] = await Promise.all([loadCatalog(tenantId, tx), getPricingPublishOptions()]);
        const group = tierGroup(catalog, groupId);
        assertTierRatioEditable(group, ratio);
        await assertLegacyMediaPricingWritable(tx, {
            tiers: catalog.groups.filter((entry) => entry.newapi_group === group.newapi_group).map(({ key }) => key),
        });
        await assertGroupsUnmanaged(tx, [group.newapi_group]);
        const current = groupRatioOf(options, group.newapi_group);
        if (current === null ? expectedRatio !== null : expectedRatio === null || !sameNumber(current, expectedRatio))
            throw new PricingPublishError('pricing_stale', '档次倍率已被其他人修改，请刷新后重新确认。');
        let writes: OptionWrite[];
        try {
            writes = planGroupRatioWrites(options, group.newapi_group, ratio);
        } catch (error) {
            toPricingError(error);
        }
        const readback = writes.length
            ? await withCustomerPricingRebase(tx, writes, writeAndVerifyRaw, {
                  beforeOptions: options,
                  actorId: context.admin.user?.id ?? null,
              })
            : options;
        const shared = new Set(
            catalog.groups.filter((row) => row.newapi_group === group.newapi_group).map((row) => row.key),
        );
        const rows = await snapshotCatalog(tx, tenantId, readback, context.admin.user?.id ?? null, ({ tier }) =>
            shared.has(tier),
        );
        await audit(tx, context, 'pricing_tier_ratio', group.key, {
            newapi_group: group.newapi_group,
            before: current,
            after: ratio,
            catalog_rows: rows,
        });
        return { unchanged: writes.length === 0, written_keys: writes.map((write) => write.key), catalog_rows: rows };
    }, TX_OPTIONS);
}

export async function saveModel(
    context: SimplePricingContext,
    name: string,
    base: EditableBasePrice,
    expectedState: string,
): Promise<SaveResult> {
    const tenantId = tenantForInsert(context.admin);
    const parsed = basePriceSchema.parse(base);
    let writer: ReturnType<typeof atomicImageWriter> | null = null;
    let affectedPartners: string[] = [];
    // An image form carries the complete model version alongside its ordinary
    // option state. Prepare the durable admission gate before any remote write.
    const journal =
        parsed.mode === 'image_resolution' || expectedState.startsWith('{')
            ? await prisma.$transaction(async (tx) => {
                  await assertPricingCatalogWritable(tx);
                  const [catalog, options] = await Promise.all([loadCatalog(tenantId, tx), getPricingPublishOptions()]);
                  await assertLegacyModelWritable(tx, catalog, name, options, parsed);
                  const users = modelUsers(catalog, name);
                  const atomic =
                      parsed.mode === 'image_resolution' || safeBase(options, name).base?.mode === 'image_resolution';
                  if (!atomic) return null;
                  if (users.some((model) => model.modality !== 'image'))
                      throw new PricingPublishError('pricing_image_modality', '按分辨率计价只能用于图片模型。', 400);
                  const config = await readModelConfig(name);
                  if (imagePricingState(options, name, config.version) !== expectedState)
                      throw new PricingPublishError(
                          'pricing_stale',
                          '该模型的计费配置已被其他人修改，请刷新后重新确认。',
                      );
                  const writes = planModelWrites(options, name, parsed);
                  return prepareImagePublication(tx, config, options, writes);
              }, TX_OPTIONS)
            : null;
    const result = await prisma
        .$transaction(async (tx) => {
            await assertPricingCatalogWritable(tx, journal ? { imagePublicationJobId: journal.id } : {});
            const [catalog, options] = await Promise.all([loadCatalog(tenantId, tx), getPricingPublishOptions()]);
            let users: CatalogRow[];
            try {
                users = modelUsers(catalog, name);
            } catch (error) {
                toPricingError(error);
            }
            await assertLegacyModelWritable(tx, catalog, name, options, parsed);
            const before = safeBase(options, name).base;
            const image = users.some((model) => model.modality === 'image');
            const atomic = parsed.mode === 'image_resolution' || before?.mode === 'image_resolution';
            if (parsed.mode === 'image_resolution' && users.some((model) => model.modality !== 'image'))
                throw new PricingPublishError('pricing_image_modality', '按分辨率计价只能用于图片模型。', 400);
            const config = image ? await readModelConfig(name) : null;
            const state = config ? imagePricingState(options, name, config.version) : modelOptionState(options, name);
            if (state !== expectedState)
                throw new PricingPublishError('pricing_stale', '该模型的计费配置已被其他人修改，请刷新后重新确认。');
            if (atomic && (!config || !journal))
                throw new PricingPublishError('pricing_image_modality', '按分辨率计价只能用于图片模型。', 400);
            let writes: OptionWrite[];
            try {
                writes = planModelWrites(options, name, parsed);
            } catch (error) {
                toPricingError(error);
            }
            const pendingCount = users.reduce((count, model) => {
                const pending = model.pending_upstream_map;
                return (
                    count +
                    (pending && typeof pending === 'object' && !Array.isArray(pending)
                        ? Object.values(pending).filter(
                              (entry) =>
                                  entry &&
                                  typeof entry === 'object' &&
                                  'upstream_model' in entry &&
                                  entry.upstream_model === name,
                          ).length
                        : 0)
                );
            }, 0);
            if (atomic) {
                writer = atomicImageWriter(config!, options);
                affectedPartners = await stagePartnerImagePricePublication(
                    tx,
                    name,
                    parsed,
                    journal!.gates,
                    context.imagePurchaseOverrides,
                );
            }
            try {
                const readback = writes.length
                    ? await withCustomerPricingRebase(tx, writes, writer?.write ?? writeAndVerifyRaw, {
                          beforeOptions: options,
                          actorId: context.admin.user?.id ?? null,
                      })
                    : options;
                const rows = await snapshotCatalog(
                    tx,
                    tenantId,
                    readback,
                    context.admin.user?.id ?? null,
                    ({ upstream_model }) => upstream_model === name,
                );
                let promoted = 0;
                if (pendingCount) {
                    const fresh = await readNewApiSyncSource();
                    const verified = syncPricesFromOptions(readback);
                    if (fingerprint(fresh.prices) !== fingerprint(verified)) {
                        // Only use prices from a synchronized read immediately before publication.
                        throw new PricingPublishError(
                            'pricing_verify_failed',
                            'new-api 目录价格在发布期间发生变化，请重新核对。',
                            502,
                        );
                    }
                    promoted = await promotePendingCatalogModels(
                        tx,
                        tenantId,
                        fresh,
                        context.admin.user?.id ?? null,
                        ({ upstream_model }) => upstream_model === name,
                    );
                }
                await audit(tx, context, 'pricing_model_base', name, {
                    before,
                    after: parsed,
                    catalog_rows: rows + promoted,
                });
                if (journal) {
                    await context.imagePurchaseOverrides?.persist(tx);
                    await completeImagePublication(tx, journal.id);
                }
                return {
                    unchanged: writes.length === 0 && promoted === 0,
                    written_keys: writes.map((write) => write.key),
                    catalog_rows: rows + promoted,
                    ...(pendingCount > promoted ? { pending_catalog_mappings: pendingCount - promoted } : {}),
                };
            } catch (error) {
                // Restore the confirmed base while tenant/request locks remain held.
                if (writer) await writer.restore();
                throw error;
            }
        }, TX_OPTIONS)
        .catch(async (error) => {
            // If the commit outcome is uncertain, the durable journal itself
            // determines whether the old contract still needs to be recovered.
            if (journal) {
                const row = await prisma.pricingPublishCoordinator.findUnique({ where: { id: 'newapi' } });
                if (row?.active_job_id === journal.id) await recoverImagePublication(journal.id);
            }
            throw error;
        });
    const pendingPartners = await finishPartnerImagePricePublication(affectedPartners);
    return { ...result, ...(pendingPartners.length ? { partner_sync_pending: pendingPartners.length } : {}) };
}

function videoQuoteWarnings(
    options: Record<string, unknown>,
    name: string,
    overrides: number,
    rule: CostRuleRow | undefined,
): string[] {
    const warnings: string[] = [
        '计费系数按两位小数向上取整，客户实付可能比目标价略高，不会更低。',
        'new-api 按模型名计价，所有渠道里同名模型的请求都按新系数扣费。',
    ];
    if (overrides) warnings.push(`${overrides} 位客户在该档次有专属倍率，他们的价格按同一比例变化。`);
    const stored = storedQuote(rule, name);
    if (stored && !stored.quote) warnings.push('该档次已有的按秒成本草稿会被这份按 token 的报价替换。');
    warnings.push(...notesFor(options, name));
    return warnings;
}

export async function previewVideoQuote(
    admin: AdminPrincipal,
    name: string,
    input: VideoQuoteInput,
): Promise<SimpleVideoQuotePreview> {
    const tenantId = tenantForInsert(admin);
    const [catalog, options, counts] = await Promise.all([
        loadCatalog(tenantId),
        getPricingPublishOptions(),
        loadCounts(tenantId),
    ]);
    const plan = planVideoQuote(catalog, options, name, input);
    if (counts.managed.has(plan.group.newapi_group)) await assertGroupsUnmanaged(prisma, [plan.group.newapi_group]);
    const rule = await prisma.pricingCostRule.findUnique({
        where: { model_id_tier: { model_id: plan.model.id, tier: plan.tier } },
        select: { id: true, model_id: true, tier: true, revision: true, config: true, updated_at: true },
    });
    const live = new Map(plan.current.cells.map((cell) => [videoTokenKey(cell), cell.price]));
    return {
        unchanged: plan.writes.length === 0,
        tier: plan.tier,
        group_ratio: plan.ratio,
        cells: plan.cells.map((cell) => {
            const current = live.get(videoTokenKey(cell))!;
            return { ...cell, current_coefficient: current, current_actual: round(current * BASE_FX * plan.ratio, 6) };
        }),
        warnings: videoQuoteWarnings(options, name, counts.overrides.get(plan.tier) ?? 0, rule ?? undefined),
    };
}

/**
 * Store the quote as the model's Portal cost rule and write the matching
 * coefficients to new-api, in one database transaction: the rule is validated
 * and saved first (so a refused rule never reaches new-api), then new-api is
 * written and read back, then the catalog snapshot and audit follow.
 */
export async function saveVideoQuote(
    context: SimplePricingContext,
    name: string,
    input: VideoQuoteInput,
    expectedState: string,
    expectedRevision: number | null,
): Promise<SaveResult> {
    const tenantId = tenantForInsert(context.admin);
    return prisma.$transaction(async (tx) => {
        await assertPricingCatalogWritable(tx);
        const [catalog, options] = await Promise.all([loadCatalog(tenantId, tx), getPricingPublishOptions()]);
        if (modelOptionState(options, name) !== expectedState)
            throw new PricingPublishError('pricing_stale', '该模型的计费配置已被其他人修改，请刷新后重新确认。');
        let plan: ReturnType<typeof planVideoQuote>;
        try {
            plan = planVideoQuote(catalog, options, name, input);
        } catch (error) {
            toPricingError(error);
        }
        await assertGroupsUnmanaged(tx, [plan.group.newapi_group]);
        await assertLegacyMediaPricingWritable(tx, {
            tiers: [plan.tier],
            modelIds: [plan.model.id],
            units: ['million_tokens'],
        });
        const existing = await tx.pricingCostRule.findUnique({
            where: { model_id_tier: { model_id: plan.model.id, tier: plan.tier } },
            select: { id: true, model_id: true, tier: true, revision: true, config: true, updated_at: true },
        });
        if ((existing?.revision ?? null) !== expectedRevision)
            throw new PricingPublishError('pricing_cost_revision', '该模型的报价已被其他人修改，请刷新后重新确认。');
        const config = videoQuoteCostConfig(input, name);
        const before = storedQuote(existing ?? undefined, name)?.quote ?? null;
        const ruleChanged = !before || JSON.stringify(videoQuoteCostConfig(before, name)) !== JSON.stringify(config);
        const officialCells = new Map(input.official.map((cell) => [videoTokenKey(cell), cell.price]));
        const officialChanged =
            !before ||
            before.official.length !== input.official.length ||
            before.official.some((cell) => officialCells.get(videoTokenKey(cell)) !== cell.price);
        if (officialChanged && !plan.writes.length) {
            const dependent = await tx.customerOfficialPriceRule.findFirst({
                where: { tenant_id: tenantId, tier_key: plan.tier, model_key: { in: ['*', plan.model.id] } },
                select: { id: true },
            });
            if (dependent)
                throw new PricingPublishError(
                    'pricing_official_reference_in_use',
                    '该官方基准已用于客户专属价，不能在计费系数不变时直接替换。请先撤销受影响的专属规则，再重新确认官方基准并发布客户价格。',
                );
        }
        if (ruleChanged)
            await saveCostRulesInTransaction(
                tx,
                [{ model_id: plan.model.id, tier: plan.tier, expected_revision: expectedRevision, config }],
                context.admin,
                { videoTokenQuote: true },
            );
        const readback = plan.writes.length
            ? await withCustomerPricingRebase(tx, plan.writes, writeAndVerifyRaw, {
                  beforeOptions: options,
                  actorId: context.admin.user?.id ?? null,
              })
            : options;
        const rows = await snapshotCatalog(
            tx,
            tenantId,
            readback,
            context.admin.user?.id ?? null,
            ({ upstream_model }) => upstream_model === name,
        );
        await audit(tx, context, 'pricing_video_quote', name, {
            tier: plan.tier,
            group_ratio: plan.ratio,
            before: { quote: before, coefficients: plan.current.cells.map((cell) => cell.price) },
            after: { quote: input, coefficients: plan.cells.map((cell) => cell.coefficient) },
            catalog_rows: rows,
        });
        return {
            unchanged: plan.writes.length === 0 && !ruleChanged,
            written_keys: plan.writes.map((write) => write.key),
            catalog_rows: rows,
        };
    }, TX_OPTIONS);
}

/** Rewrite every stale/missing catalog snapshot from what new-api bills now. Never writes new-api. */
export async function resyncCatalog(context: SimplePricingContext): Promise<SaveResult> {
    const tenantId = tenantForInsert(context.admin);
    return prisma.$transaction(async (tx) => {
        await assertPricingCatalogWritable(tx);
        const options = await getPricingPublishOptions();
        const rows = await snapshotCatalog(tx, tenantId, options, context.admin.user?.id ?? null, () => true);
        await audit(tx, context, 'pricing_catalog_resync', tenantId, { catalog_rows: rows });
        return { unchanged: rows === 0, written_keys: [], catalog_rows: rows };
    }, TX_OPTIONS);
}

/** 进货率 is Portal-only bookkeeping for margins and upstream checks; it never touches new-api. */
export async function savePurchaseRate(
    context: SimplePricingContext,
    groupId: string,
    rate: number | null,
): Promise<{ purchase_rate: number | null }> {
    if (rate !== null && (!Number.isFinite(rate) || rate <= 0 || rate > 1000))
        throw new SimplePricingError('pricing_purchase_rate_invalid', '进货率须为 0 到 1000 之间的正数。', 400);
    const tenantId = tenantForInsert(context.admin);
    const next = rate === null ? null : round(rate, 6);
    return prisma.$transaction(async (tx) => {
        await assertPricingCatalogWritable(tx);
        const group = tierGroup(await loadCatalog(tenantId, tx), groupId);
        await assertLegacyMediaPricingWritable(tx, { tiers: [group.key] });
        await tx.channelGroup.update({ where: { id: group.id }, data: { purchase_rate: next } });
        await audit(tx, context, 'pricing_tier_purchase_rate', group.key, {
            before: num(group.purchase_rate),
            after: next,
        });
        return { purchase_rate: next };
    });
}

// ── bill check ──

export interface LoggedBillLookup {
    log: LoggedBill;
    /** Enabled tier whose new-api group billed this request; null when none matches. */
    tier: string | null;
}

/** Read one consume log by request_id for the bill check. Read-only against new-api. */
export async function lookupBillLog(admin: AdminPrincipal, requestId: string): Promise<LoggedBillLookup> {
    const tenantId = tenantForInsert(admin);
    const [catalog, logs] = await Promise.all([
        loadCatalog(tenantId),
        queryLogs({ request_id: requestId, type: 2, page_size: 5 }),
    ]);
    const row = logs.items.find((item) => item.request_id === requestId);
    if (!row) throw new SimplePricingError('pricing_log_not_found', '没有找到这条消费日志，请核对 request_id。', 404);
    const log = parseLoggedBill(row);
    return { log, tier: catalog.groups.find((group) => group.newapi_group === log.group)?.key ?? null };
}

// ── runtime check ──

export interface RuntimeCheck {
    name: string;
    ok: boolean;
    diffs: string[];
}

/**
 * Compare new-api's public /api/pricing with its options. Informational only:
 * new-api may cache the pricing page for about a minute after a save.
 */
export async function verifyRuntime(names: string[]): Promise<{ models: RuntimeCheck[]; groups: RuntimeCheck[] }> {
    const [options, runtime] = await Promise.all([getPricingPublishOptions(), getPricingRuntimeModels(names)]);
    const models = runtime.models.map((row): RuntimeCheck => {
        const diffs: string[] = [];
        if (hasTimeOfDayPrice(options, row.model_name) || hasRequestRulePrice(options, row.model_name)) {
            // Portal never writes these; only check that new-api's runtime holds the configured formula.
            const expression = optionDict(options, EXPR_KEY, true)[row.model_name];
            if (row.billing_mode !== 'tiered_expr' || row.billing_expr !== expression)
                diffs.push(
                    hasTimeOfDayPrice(options, row.model_name)
                        ? '分时段公式与配置不一致。'
                        : '请求倍率公式与配置不一致。',
                );
            return { name: row.model_name, ok: diffs.length === 0, diffs };
        }
        const base = safeBase(options, row.model_name).base;
        if (!base) diffs.push('Portal 读不到该模型的基础价。');
        else if (base.mode === 'per_call') {
            if (row.quota_type !== 1 || !sameNumber(row.model_price, base.price)) diffs.push('按次价与配置不一致。');
        } else if (base.mode === 'tiered' || base.mode === 'video_token' || base.mode === 'image_resolution') {
            const expression = optionDict(options, EXPR_KEY, true)[row.model_name];
            if (row.billing_mode !== 'tiered_expr' || row.billing_expr !== expression)
                diffs.push('阶梯公式与配置不一致。');
        } else {
            if (row.quota_type !== 0) diffs.push('计费方式不是按 Token。');
            if (!sameNumber(row.model_ratio, base.input / RATIO_UNIT)) diffs.push('输入倍率与配置不一致。');
            if (base.input > 0 && !sameNumber(row.completion_ratio, base.output / base.input))
                diffs.push('输出倍率与配置不一致。');
            const mode = optionDict(options, MODE_KEY, true)[row.model_name];
            if (row.billing_mode === 'tiered_expr' || mode === 'tiered_expr') diffs.push('运行时仍在阶梯模式。');
        }
        return { name: row.model_name, ok: diffs.length === 0, diffs };
    });
    const configured = optionDict(options, 'GroupRatio');
    const groups = Object.entries(runtime.group_ratio).map(([group, ratio]): RuntimeCheck => {
        const expected = configured[group];
        const ok = typeof expected === 'number' && sameNumber(expected, ratio);
        return {
            name: group,
            ok,
            diffs: ok ? [] : [`运行时倍率 ${ratio} 与配置 ${String(expected ?? '无')} 不一致。`],
        };
    });
    return { models, groups };
}

export { SimplePricingError };

/** Publish actual CNY / million token prices while preserving the official procurement quote. */
export async function saveDirectVideoPrices(
    context: SimplePricingContext,
    name: string,
    tier: string,
    prices: Record<string, number>,
    expectedState: string,
    expectedRatio: number,
): Promise<SaveResult> {
    const tenantId = tenantForInsert(context.admin);
    return prisma.$transaction(async (tx) => {
        await assertPricingCatalogWritable(tx);
        const [catalog, options] = await Promise.all([loadCatalog(tenantId, tx), getPricingPublishOptions()]);
        const uses = catalog.models.flatMap((model) =>
            mappings(model, new Set(catalog.groups.map((group) => group.key))).filter(
                (mapping) => mapping.upstream_model === name,
            ),
        );
        if (uses.length !== 1 || uses[0].tier !== tier)
            throw new PricingPublishError('pricing_model_shared', '当前模型与其他分组共用计费公式，无法独立改价。');
        const group = catalog.groups.find((row) => row.key === tier)!;
        await assertGroupsUnmanaged(tx, [group.newapi_group]);
        const ratio = groupRatioOf(options, group.newapi_group);
        if (ratio !== expectedRatio || modelOptionState(options, name) !== expectedState)
            throw new PricingPublishError('pricing_stale', '计费配置已变化，请刷新后重试。');
        const base = safeBase(options, name).base;
        if (base?.mode !== 'video_token' || hasTimeOfDayPrice(options, name) || hasRequestRulePrice(options, name))
            throw new PricingPublishError('pricing_video_token_invalid', '无法核实该视频的固定规格计费。');
        const cells = base.cells.map((cell) => {
            const target = prices[videoTokenKey(cell)];
            if (target === undefined) return cell;
            const coefficient = Number((target / (expectedRatio * BASE_FX)).toFixed(8));
            if (!(coefficient > 0) || Math.abs(coefficient * expectedRatio * BASE_FX - target) > 1e-7)
                throw new PricingPublishError('pricing_invalid_precision', '售价超出当前计费公式精度。', 400);
            return { ...cell, price: coefficient };
        });
        const writes = planVideoTokenWrites(options, name, cells);
        const readback = writes.length
            ? await withCustomerPricingRebase(tx, writes, writeAndVerifyRaw, {
                  beforeOptions: options,
                  actorId: context.admin.user?.id ?? null,
              })
            : options;
        const rows = await snapshotCatalog(
            tx,
            tenantId,
            readback,
            context.admin.user?.id ?? null,
            (mapping) => mapping.upstream_model === name,
        );
        await audit(tx, context, 'pricing_video_amounts', name, {
            tier,
            before: base.cells,
            after: cells,
            catalog_rows: rows,
        });
        return { unchanged: writes.length === 0, written_keys: writes.map((write) => write.key), catalog_rows: rows };
    }, TX_OPTIONS);
}
