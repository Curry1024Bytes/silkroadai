/**
 * 机器可读模型目录(借鉴 OpenRouter `/api/v1/models` 模式)。
 *
 * 客户今天从 `GET /v1/models` 只拿到裸 OpenAI 列表(id/object/created/owned_by),
 * 价格、模态、能力全要人肉翻网页。本模块给代理层的 /models 拦截提供增强数据:
 * 每个条目追加一个 `silkroadai` 命名空间字段(display_name / vendor / type /
 * vision / context_window / 按客户档次解析的 $ 价格)。OpenAI SDK 对未知字段
 * 自动忽略 → 存量客户端零影响;工具链(litellm、网关、比价脚本)可编程发现。
 *
 * 设计约束:
 *  - 普通模型保留上游条目和顺序。SD特惠聚合为公开模型，过滤内部 SKU。
 *  - 目录或档次不可用时，由代理返回过滤后的上游目录。
 *  - 价格【只给精确档次命中】:客户档(NewApiToken.tier,即 ChannelGroup.key /
 *    CatalogPrice.tier 的 key 空间)没定价的模型 pricing=null,不回退别档 ——
 *    错价比没价危害大。
 */
import { PLATFORM_MONEY } from '@/lib/format/platform-money';
import {
    SD_SPECIAL_GROUP,
    getActiveSdSpecialModels,
    isSdSpecialLegacyModel,
    isSdSpecialPublicModel,
    sdSpecialPrices,
} from '@/lib/sd-special-video';
import { loadAigasSeedanceCallRetail } from '@/lib/admin/aigas-seedance-call-retail';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { categorizeByType, categorizeByVendor, type TypeName, type VendorName } from '@/lib/models/categorize';
import { AIGAS_AUDIO_MODEL, AIGAS_AUDIO_PLUGIN_KEY, readTaskPluginKey } from '@/lib/newapi/catalog-sync-advanced';
import { getOption, getTokenForCustomer, listChannelsForCatalogSync } from '@/lib/newapi/client';
import { resolveVerifiedSystemTokenOwner } from '@/lib/newapi/system-token-ownership';
import { listUserTierMultipliers } from '@/lib/newapi/user-tier-multiplier';
import { isPartnerTenant } from '@/lib/partner/group';
import { loadPartnerPriceDisplay } from '@/lib/partner/display-pricing';
import {
    AIGAS_SEEDANCE_CALL_GROUP,
    AIGAS_SEEDANCE_CALL_MODELS,
    AIGAS_SEEDANCE_CALL_PLUGIN_KEY,
    isAigasSeedanceCallModel,
} from '@/lib/aigas-seedance-call';
import { scalePricingAmount } from '@/lib/models/tiered-pricing-details';
import type { PriceProvenance } from './price-provenance';
import { loadCustomerOfficialQuotes } from '@/lib/customer-pricing/presentation';
import type { CustomerPriceDisplay } from '@/lib/customer-pricing/types';
import {
    parseCatalogBillingDetails,
    primaryTokenRates,
    scaleCatalogBillingDetails,
    type CatalogBillingDetails,
} from './catalog-pricing-details';

export interface TierPricing {
    /** $ / 1M input tokens(chat 类);image 模型为 null */
    input_cny_per_1m: number | null;
    /** $ / 1M output tokens */
    output_cny_per_1m: number | null;
    /** Fixed media price in platform $ per request. */
    per_image_cny: number | null;
    /** Scalar token prices are the first tier when full conditional prices are present. */
    billing_details?: CatalogBillingDetails;
    /** Present only when the displayed Seedance quote matches the active operator-maintained pricing rule. */
    price_provenance?: PriceProvenance;
    /** Customer-specific price explanation; contains no purchasing costs or internal groups. */
    customer_pricing?: CustomerPriceDisplay;
}

// Add aliases only after resolving the key's effective price. Keep legacy
// names, nulls and billing_details intact for existing SDKs and cached data.
function publicPricing(price: TierPricing | null) {
    if (!price) return null;
    return {
        ...price,
        currency: PLATFORM_MONEY.currency,
        input_usd_per_1m: price.input_cny_per_1m,
        output_usd_per_1m: price.output_cny_per_1m,
        per_image_usd: price.per_image_cny,
    };
}

export interface CatalogPricingContext {
    tier: string;
    /** Dedicated GroupGroupRatio / public GroupRatio; never multiply the two ratios together. */
    multiplierScale: number;
    /** Individually verified native quotes for customer/model official-price rules. */
    modelPrices?: Map<string, TierPricing>;
    /** Explicit allowlist for a managed partner tier. */
    partnerModels?: Set<string>;
    sdSpecial?: true;
    /** Only the dedicated per-call billing group may expose the six raw Seedance SKUs. */
    aigasSeedanceCall?: { channelId: number; prices: ReadonlyMap<string, number> };
    /** Native key scope for the authenticated empty-list fallback. Null means unrestricted. */
    sdSpecialFallbackSkus?: ReadonlySet<string> | null;
    taskModels?: Set<string>;
}

export interface CatalogMetaEntry {
    display_name: string;
    context_window: number | null;
    /** dynamic ChannelGroup.key → 该档最新价(effective_from 最新的一版) */
    pricesByTier: Map<string, TierPricing>;
    callChannels?: Map<string, number>;
}

/** 客户条目上的命名空间扩展字段(JSON 输出形)。
 *  ⚠️ `type` 是 portal 全站统一的【展示分类】(与 /models 页、chat picker 同一套
 *  categorize 规则):具备视觉能力的对话旗舰归 'vision' 而非 'chat' —— 按
 *  type==='chat' 过滤会漏掉它们。判断「能不能对话」用 type ∈ {chat, vision},
 *  判断「收不收图」用布尔 `vision`(能力位)。 */
export interface SilkroadaiModelExtra {
    display_name?: string;
    vendor: VendorName;
    type: TypeName;
    vision: boolean;
    context_window?: number;
    /** 本响应价格对应的档次(= 请求 key 的档) */
    tier: string;
    /** 该档无定价 → null(不回退别档) */
    pricing: ReturnType<typeof publicPricing>;
}

const META_TTL_MS = 60_000;
let metaCache: { at: number; revision: number; map: Map<string, CatalogMetaEntry> } | null = null;

/** 测试用:清模块级缓存。 */
export function resetCatalogMetaCacheForTests(): void {
    metaCache = null;
}

const toNum = (d: unknown): number | null => (d == null ? null : Number(d));

/**
 * 目录元数据(slug → display_name/context_window/分档最新价),60s 模块缓存。
 * 每次读共享发布版本；目录事务提交后，即使另一个 Portal 进程的 TTL 未过也必须刷新。
 * 版本读取失败仍抛给调用方透传，不能用无法核验版本的旧价格兜底。
 */
export async function loadCatalogMeta(): Promise<Map<string, CatalogMetaEntry>> {
    const coordinator = await prisma.pricingPublishCoordinator.findUnique({
        where: { id: 'newapi' },
        select: { revision: true },
    });
    const revision = coordinator?.revision ?? 0;
    if (metaCache && metaCache.revision === revision && Date.now() - metaCache.at < META_TTL_MS) return metaCache.map;
    const rows = await prisma.catalogModel.findMany({
        // ⚠️ 必须锁平台主体:slug 仅在 tenant 内唯一(@@unique([tenant_id, slug])),
        // P6c 白标 tenant 自定价上线后,不过滤会让 tenant 行按 slug 随机覆盖平台行 →
        // 平台客户看到别人的价(billing meter.ts 全部按 tenant 过滤,这里同标准)。
        where: { enabled: true, tenant_id: PLATFORM_TENANT_ID },
        // 只取已生效的价(effective_from ≤ now):与计费侧 pickEffectivePrice 对齐,
        // 未来定的排期价不能提前登在目录上(目录说 A 价、账单扣 B 价 = 事故)。
        include: {
            prices: {
                where: { effective_from: { lte: new Date() } },
                orderBy: { effective_from: 'desc' },
            },
        },
    });
    const map = new Map<string, CatalogMetaEntry>();
    for (const row of rows) {
        const pricesByTier = new Map<string, TierPricing>();
        const callChannels = new Map<string, number>();
        const upstreamMap =
            row.upstream_map && typeof row.upstream_map === 'object' && !Array.isArray(row.upstream_map)
                ? (row.upstream_map as Record<string, unknown>)
                : {};
        // prices 已按 effective_from 降序 → 每个 tier 第一条 = 现行价
        for (const p of row.prices) {
            if (!Object.hasOwn(upstreamMap, p.tier)) continue; // 历史价不等于当前仍可路由
            if (pricesByTier.has(p.tier)) continue;
            if (isAigasSeedanceCallModel(row.slug)) {
                const mapping = upstreamMap[p.tier];
                if (
                    row.archived ||
                    !mapping ||
                    typeof mapping !== 'object' ||
                    !('upstream_model' in mapping) ||
                    mapping.upstream_model !== row.slug ||
                    !('channel_id' in mapping) ||
                    typeof mapping.channel_id !== 'number'
                )
                    continue;
                callChannels.set(p.tier, mapping.channel_id);
            }
            const details = parseCatalogBillingDetails(p.billing_details);
            const tokenRates = primaryTokenRates(details);
            pricesByTier.set(p.tier, {
                input_cny_per_1m: tokenRates?.input ?? toNum(p.input_cny_per_1m),
                output_cny_per_1m: tokenRates?.output ?? toNum(p.output_cny_per_1m),
                per_image_cny: toNum(p.per_image_cny),
                ...(details ? { billing_details: details } : {}),
            });
        }
        map.set(row.slug, {
            display_name: row.display_name,
            context_window: row.context_window ?? null,
            pricesByTier,
            ...(callChannels.size && { callChannels }),
        });
    }
    metaCache = { at: Date.now(), revision, map };
    return map;
}

/**
 * 代理客户的可读目录口径：把代理租户的档次映射到平台的同名计费分组，
 * 取平台档次的价格快照再乘代理零售率。分组没对代理开放时失败关闭（调用方回退）。
 */
async function resolvePartnerCatalogContext(
    partnerTierKey: string,
    tenantId: string,
    forOwner = false,
    verifiedPublicGroup?: string,
): Promise<CatalogPricingContext> {
    const [partnerTier, display] = await Promise.all([
        verifiedPublicGroup
            ? Promise.resolve(null)
            : prisma.channelGroup.findFirst({
                  where: { tenant_id: tenantId, key: partnerTierKey, enabled: true },
                  select: { newapi_group: true },
              }),
        loadPartnerPriceDisplay(tenantId, { forOwner }),
    ]);
    const platformTier = await prisma.channelGroup.findFirst({
        where: {
            tenant_id: PLATFORM_TENANT_ID,
            ...(verifiedPublicGroup
                ? { key: partnerTierKey, newapi_group: verifiedPublicGroup }
                : partnerTier
                  ? { newapi_group: partnerTier.newapi_group }
                  : { key: partnerTierKey }),
            enabled: true,
        },
        select: { key: true, newapi_group: true },
    });
    if (!platformTier || !display) throw new Error('catalog tier is unavailable');
    const suffix = `\u0000${platformTier.key}`;
    const modelPrices = new Map(
        [...display.models.prices].flatMap(([key, value]) =>
            key.endsWith(suffix) && !isAigasSeedanceCallModel(key.slice(0, -suffix.length))
                ? [[key.slice(0, -suffix.length), value] as const]
                : [],
        ),
    );
    if (!modelPrices.size) throw new Error('partner tier is not open for this customer');
    const partnerModels = new Set(modelPrices.keys());
    return {
        tier: platformTier.key,
        multiplierScale: 1,
        modelPrices,
        partnerModels,
        ...(platformTier.newapi_group === SD_SPECIAL_GROUP ? { sdSpecial: true } : {}),
    };
}

/** The upstream authorizes the original key, and Portal supplies the sellable partner catalog. */
export async function loadPartnerMachineCatalog(args: {
    tenantId: string;
    tierKey: string;
    allowedModels?: ReadonlySet<string>;
    forOwner?: boolean;
}) {
    const [context, meta] = await Promise.all([
        resolvePartnerCatalogContext(args.tierKey, args.tenantId, args.forOwner),
        loadCatalogMeta(),
    ]);
    const data = [...(context.partnerModels ?? [])].flatMap((model) =>
        !args.allowedModels || args.allowedModels.has(model)
            ? [{ id: model, object: 'model', owned_by: 'llmroute' }]
            : [],
    );
    const catalog = enrichModelList({ object: 'list', data }, context, meta);
    if (!Array.isArray(catalog.data)) throw new Error('invalid partner model list');
    return { ...catalog, data: catalog.data as Array<{ id: string; silkroadai: SilkroadaiModelExtra }> };
}

/** Resolve the customer-specific price factor without caching it across customers. */
export async function resolveCatalogPricingContextFromAuthHeader(
    authHeader: string | null,
    upstreamListIsEmpty = false,
    nativeBearerAuthenticated = false,
    forCallSubmit = false,
): Promise<CatalogPricingContext> {
    const m = authHeader?.match(/^Bearer\s+(.+)$/i);
    if (!m) throw new Error('cannot resolve catalog tier without a bearer token');
    const raw = m[1].startsWith('sk-') ? m[1].slice(3) : m[1];
    if (!raw) throw new Error('cannot resolve catalog tier from an empty bearer token');
    const token = await prisma.newApiToken.findUnique({
        where: { newapi_token_value: raw },
        select: { tier: true, user_id: true, status: true, user: { select: { tenant_id: true } } },
    });
    const system = token ? null : await resolveVerifiedSystemTokenOwner(raw, true, nativeBearerAuthenticated);
    if (token ? token.status !== 'active' : !system)
        throw new Error('bearer token is not an active Portal customer token');
    const tenantId = token ? (token.user?.tenant_id ?? null) : system!.tenant_id;
    const tier = token ? token.tier : system!.tierKey;
    const userId = token ? token.user_id : system!.id;
    // 代理客户按代理零售率,已验证的代理所有者系统 Key 按本人批发价。
    if (isPartnerTenant(tenantId)) {
        const context = await resolvePartnerCatalogContext(tier, tenantId, system?.forOwner, system?.publicGroup);
        if (context.sdSpecial && upstreamListIsEmpty && system?.nativeGroup === SD_SPECIAL_GROUP) {
            context.sdSpecialFallbackSkus = context.partnerModels;
        }
        return context;
    }
    const [group, overrides, officialQuotes] = await Promise.all([
        prisma.channelGroup.findFirst({
            where: {
                tenant_id: PLATFORM_TENANT_ID,
                key: tier,
                enabled: true,
                ...(system ? { newapi_group: system.publicGroup } : {}),
            },
            select: { newapi_group: true, newapi_channel_ids: true, billing_unit: true },
        }),
        listUserTierMultipliers(userId),
        loadCustomerOfficialQuotes(userId),
    ]);
    if (!group) throw new Error('catalog tier is unavailable');
    const matches = overrides.filter(
        (rule) => rule.tier_key === tier && rule.newapi_billing_group === group.newapi_group,
    );
    const modelPrices = new Map(
        [...officialQuotes]
            .filter(([key]) => key.endsWith(`\u0000${tier}`))
            .map(([key, price]) => [key.split('\u0000')[0], price]),
    );
    let fallbackSkus: ReadonlySet<string> | null | undefined;
    // Native /models omits models billed exclusively by a task plugin.
    const plugin =
        group.newapi_group === AIGAS_SEEDANCE_CALL_GROUP
            ? AIGAS_SEEDANCE_CALL_PLUGIN_KEY
            : group.newapi_group === 'Seed Audio'
              ? AIGAS_AUDIO_PLUGIN_KEY
              : group.newapi_group === 'Wan 3.0'
                ? 'aigas-wan'
                : undefined;
    const callGroup = plugin === AIGAS_SEEDANCE_CALL_PLUGIN_KEY;
    const checkScope = callGroup
        ? (nativeBearerAuthenticated || forCallSubmit) &&
          group.billing_unit === 'call' &&
          group.newapi_channel_ids.length === 1 &&
          !matches.length
        : upstreamListIsEmpty && (group.newapi_group === SD_SPECIAL_GROUP || (plugin && nativeBearerAuthenticated));
    if (checkScope && system?.nativeGroup === group.newapi_group) {
        // The verified managed token is unlimited and carries no model restriction.
        fallbackSkus = null;
    } else if (checkScope && token) {
        const binding = await prisma.newApiToken.findUnique({
            where: { newapi_token_value: raw, ...(callGroup && { user_id: userId, tier, status: 'active' }) },
            select: {
                newapi_token_id: true,
                user: { select: { newapi_user_id: true, newapi_access_token: true } },
            },
        });
        const owner = binding?.user;
        if (binding && owner?.newapi_user_id != null && owner.newapi_access_token) {
            const native = await getTokenForCustomer(
                { userId: owner.newapi_user_id, accessToken: owner.newapi_access_token },
                binding.newapi_token_id,
                2000,
            );
            const validCallToken =
                native.id === binding.newapi_token_id &&
                typeof native.model_limits_enabled === 'boolean' &&
                (native.expired_time === -1 || native.expired_time > Date.now() / 1000) &&
                !native.cross_group_retry &&
                !native.auto_groups?.length;
            if (
                (!callGroup || validCallToken) &&
                native.group === group.newapi_group &&
                native.status === 1 &&
                native.user_id === owner.newapi_user_id
            ) {
                fallbackSkus = native.model_limits_enabled
                    ? new Set(native.model_limits.split(',').map((sku) => sku.trim()))
                    : null;
            }
        }
    }
    const taskModels = new Set<string>();
    const callPrices = new Map<string, number>();
    if (callGroup && fallbackSkus !== undefined) {
        const allowed = AIGAS_SEEDANCE_CALL_MODELS.filter(
            (model) => (!fallbackSkus || fallbackSkus.has(model)) && !modelPrices.has(model),
        );
        const rows = await loadAigasSeedanceCallRetail(group.newapi_group, allowed);
        for (const row of rows) {
            if (!row.ready || row.channel_id !== group.newapi_channel_ids[0] || !row.price) continue;
            callPrices.set(row.sku, row.price);
            taskModels.add(row.sku);
        }
    } else if (plugin && fallbackSkus !== undefined) {
        const channels = await listChannelsForCatalogSync();
        for (const channel of channels) {
            if (
                channel.status !== 1 ||
                !group.newapi_channel_ids.includes(channel.id) ||
                readTaskPluginKey(channel.type, channel.setting) !== plugin ||
                typeof channel.group !== 'string' ||
                !channel.group
                    .split(',')
                    .map((name) => name.trim())
                    .includes(group.newapi_group) ||
                typeof channel.models !== 'string'
            )
                continue;
            for (const id of channel.models.split(',').map((name) => name.trim())) {
                if (fallbackSkus && !fallbackSkus.has(id)) continue;
                const matchesPlugin =
                    plugin === AIGAS_AUDIO_PLUGIN_KEY
                        ? id === AIGAS_AUDIO_MODEL
                        : /^wan3\.0-(?:480p|720p|1080p)(?:-prime)?-官方版$/.test(id);
                if (matchesPlugin) taskModels.add(id);
            }
        }
    }
    const context = (multiplierScale: number): CatalogPricingContext => {
        const value: CatalogPricingContext = { tier: tier, multiplierScale };
        if (group.newapi_group === SD_SPECIAL_GROUP) value.sdSpecial = true;
        if (callGroup) value.aigasSeedanceCall = { channelId: group.newapi_channel_ids[0], prices: callPrices };
        if (value.sdSpecial && fallbackSkus !== undefined) value.sdSpecialFallbackSkus = fallbackSkus;
        if (taskModels.size) value.taskModels = taskModels;
        if (modelPrices.size > 0) value.modelPrices = modelPrices;
        return value;
    };
    if (matches.length === 0) return context(1);
    if (matches.length !== 1) throw new Error('ambiguous customer pricing multiplier');
    const publicRatios: unknown = JSON.parse((await getOption('GroupRatio')) ?? '{}');
    const publicRatio =
        publicRatios && typeof publicRatios === 'object' && !Array.isArray(publicRatios)
            ? (publicRatios as Record<string, unknown>)[group.newapi_group]
            : null;
    const effectiveRatio = Number(matches[0].multiplier);
    if (
        typeof publicRatio !== 'number' ||
        !Number.isFinite(publicRatio) ||
        publicRatio <= 0 ||
        !Number.isFinite(effectiveRatio) ||
        effectiveRatio < 0
    )
        throw new Error('cannot verify customer pricing multiplier');
    return context(effectiveRatio / publicRatio);
}

/**
 * 从 Authorization 头解析客户档次:sk- → NewApiToken.tier。
 * 查不到(system token / 未知 key / 无头)就失败关闭,由调用方整体回退原始
 * new-api payload。价格缺失比展示错误档次的价格安全。
 */
export async function resolveTierFromAuthHeader(authHeader: string | null): Promise<string> {
    const m = authHeader?.match(/^Bearer\s+(.+)$/i);
    if (!m) throw new Error('cannot resolve catalog tier without a bearer token');
    const raw = m[1].startsWith('sk-') ? m[1].slice(3) : m[1];
    if (!raw) throw new Error('cannot resolve catalog tier from an empty bearer token');
    const token = await prisma.newApiToken.findUnique({
        where: { newapi_token_value: raw },
        select: { tier: true },
    });
    if (!token) throw new Error('bearer token is not a Portal customer token');
    return token.tier;
}

export function verifiedSeedanceCall(
    model: string,
    context: CatalogPricingContext,
    meta: Map<string, CatalogMetaEntry>,
): boolean {
    const call = context.aigasSeedanceCall;
    const entry = meta.get(model);
    const details = entry?.pricesByTier.get(context.tier)?.billing_details;
    return Boolean(
        call &&
        isAigasSeedanceCallModel(model) &&
        context.taskModels?.has(model) &&
        !context.partnerModels &&
        context.multiplierScale === 1 &&
        !context.modelPrices?.has(model) &&
        entry?.callChannels?.get(context.tier) === call.channelId &&
        details?.mode === 'media' &&
        details.unit === 'cny_per_request' &&
        !details.scheduled_discount &&
        !Object.keys(details.resolution_prices).length &&
        details.default_price !== null &&
        details.default_price > 0 &&
        call.prices.get(model) === details.default_price,
    );
}

/**
 * 纯函数:OpenAI 模型列表 payload → 每个条目追加 `silkroadai` 字段。
 * 保留普通模型条目，按 Key 的范围聚合 SD 特惠。
 */
export function enrichModelList(
    payload: Record<string, unknown>,
    context: string | CatalogPricingContext,
    meta: Map<string, CatalogMetaEntry>,
): Record<string, unknown> {
    const data = payload.data;
    if (!Array.isArray(data)) throw new Error('model list payload has no data array');
    const { tier, multiplierScale } = typeof context === 'string' ? { tier: context, multiplierScale: 1 } : context;
    // Validate even an empty catalog; a bad customer context must not be treated as the public price.
    scalePricingAmount(0, multiplierScale);
    const partnerModels = typeof context === 'string' ? undefined : context.partnerModels;
    const entries = partnerModels
        ? data.filter((entry) => entry && typeof entry === 'object' && partnerModels.has(entry.id))
        : data;
    if (!data.length && typeof context !== 'string' && context.taskModels && !partnerModels) {
        const visible = [...context.taskModels].flatMap((id) => {
            const details = meta.get(id)?.pricesByTier.get(tier)?.billing_details;
            const unit =
                id === AIGAS_AUDIO_MODEL || isAigasSeedanceCallModel(id) ? 'cny_per_request' : 'cny_per_second';
            if (details?.mode !== 'media' || details.unit !== unit || !details.default_price) return [];
            return [{ id, object: 'model', created: 0, owned_by: 'llmroute' }];
        });
        if (visible.length) return enrichModelList({ ...payload, data: visible }, context, meta);
    }
    const enriched = entries.map((entry) => {
        if (!entry || typeof entry !== 'object' || typeof (entry as Record<string, unknown>).id !== 'string') {
            return entry; // 形状怪的条目原样保留
        }
        const id = (entry as Record<string, unknown>).id as string;
        const cat = meta.get(id);
        const type = categorizeByType(id);
        const publicPrice = cat?.pricesByTier.get(tier);
        const pricing =
            (typeof context === 'string' ? undefined : context.modelPrices?.get(id)) ??
            (publicPrice
                ? {
                      input_cny_per_1m:
                          publicPrice.input_cny_per_1m == null
                              ? null
                              : scalePricingAmount(publicPrice.input_cny_per_1m, multiplierScale),
                      output_cny_per_1m:
                          publicPrice.output_cny_per_1m == null
                              ? null
                              : scalePricingAmount(publicPrice.output_cny_per_1m, multiplierScale),
                      per_image_cny:
                          publicPrice.per_image_cny == null
                              ? null
                              : scalePricingAmount(publicPrice.per_image_cny, multiplierScale),
                      ...(publicPrice.billing_details
                          ? {
                                billing_details: scaleCatalogBillingDetails(
                                    publicPrice.billing_details,
                                    multiplierScale,
                                ),
                            }
                          : {}),
                  }
                : null);
        const extra: SilkroadaiModelExtra = {
            ...(cat ? { display_name: cat.display_name } : {}),
            vendor: categorizeByVendor(id),
            type,
            vision: type === 'vision',
            ...(cat?.context_window != null ? { context_window: cat.context_window } : {}),
            tier,
            pricing: publicPricing(pricing),
        };
        return { ...(entry as Record<string, unknown>), silkroadai: extra };
    });
    const filtered = {
        ...payload,
        data: enriched.filter((entry) => {
            if (typeof entry?.id !== 'string') return true;
            if (isAigasSeedanceCallModel(entry.id))
                return typeof context !== 'string' && verifiedSeedanceCall(entry.id, context, meta);
            return !isSdSpecialLegacyModel(entry.id) && !isSdSpecialPublicModel(entry.id);
        }),
    };
    if (typeof context !== 'string' && context.sdSpecial) {
        const listed = new Map(
            enriched.flatMap((entry) =>
                entry && typeof entry.id === 'string' ? [[entry.id, entry.silkroadai?.pricing] as const] : [],
            ),
        );
        const publicModels = getActiveSdSpecialModels().flatMap((id) => {
            const pricing = sdSpecialPrices(id, (sku) => {
                if (data.length !== 0) return listed.get(sku);
                // SD特惠 has previously returned an authenticated empty model list despite active routes.
                const allowed = context.sdSpecialFallbackSkus;
                if (allowed === undefined || (allowed !== null && !allowed.has(sku))) return null;
                const price = meta.get(sku)?.pricesByTier.get(tier);
                return (
                    context.modelPrices?.get(sku) ??
                    (price?.billing_details
                        ? {
                              ...price,
                              billing_details: scaleCatalogBillingDetails(price.billing_details, multiplierScale),
                          }
                        : null)
                );
            });
            if (!pricing) return [];
            const extra: SilkroadaiModelExtra = {
                vendor: 'ByteDance',
                type: 'video',
                vision: false,
                tier,
                pricing: publicPricing(pricing),
            };
            return [{ id, object: 'model', created: 0, owned_by: 'llmroute', silkroadai: extra }];
        });
        return { ...filtered, data: [...(filtered.data as unknown[]), ...publicModels] };
    }
    return filtered;
}

/** Do not expose internal SD IDs on the enrichment failure path either. */
export function hideSdSpecialInternalModels(payload: Record<string, unknown>): Record<string, unknown> {
    if (!Array.isArray(payload.data)) return payload;
    const data = payload.data.filter(
        (entry) =>
            typeof entry?.id !== 'string' || (!isSdSpecialLegacyModel(entry.id) && !isSdSpecialPublicModel(entry.id)),
    );
    return data.length === payload.data.length ? payload : { ...payload, data };
}
