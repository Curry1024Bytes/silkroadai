import 'server-only';

import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { assertPricingCatalogWritable, PricingPublishError } from '@/lib/admin/pricing-publish-lock';
import { withPlatformMediaPublication } from '@/lib/admin/platform-media-lock';
import { BASE_FX, customerPrice, groupRatioOf, readBasePrice, type BasePrice } from '@/lib/admin/pricing-simple-core';
import { pricingCostConfigSchema } from '@/lib/admin/pricing-cost';
import { videoQuoteFromCostConfig } from '@/lib/admin/pricing-video-quote';
import { videoTokenKey } from '@/lib/admin/pricing-video-token-expression';
import { groupImageResolution, normalizeImageResolution } from '@/lib/admin/pricing-image-expression';
import { flattenBase, roundPrice } from '@/lib/customer-pricing/math';
import { prisma } from '@/lib/db';
import { getPricingPublishOptions, getSaleRuleOptions, listChannelsForCatalogSync } from '@/lib/newapi/client';
import type { TierPricing } from '@/lib/models/machine-catalog';
import { scalePricingAmount } from '@/lib/models/tiered-pricing-details';
import { scaleCatalogBillingDetails, type CatalogBillingDetails } from '@/lib/models/catalog-pricing-details';
import { syncPricesFromOptions } from '@/lib/newapi/catalog-sync-prices';
import {
    advancedSyncPrice,
    AIGAS_AUDIO_MODEL,
    AIGAS_AUDIO_PLUGIN_KEY,
    aigasSecondPrice,
    catalogScheduledDiscount,
    pluginSecondPrice,
    readTaskPluginKey,
    syncDictionary,
} from '@/lib/newapi/catalog-sync-advanced';
import { arkOfficialPrice } from '@/lib/seedance/official-rates';
import { SD_SPECIAL_GROUP, sdSpecialPublicModelForSku, sdSpecialSpecs } from '@/lib/sd-special-video';
import { PartnerPricingError, PartnerPricingSyncPendingError } from './errors';
import { isPartnerTenant, partnerOwnerUserGroup, partnerUserGroup } from './group';
import { ratioSchema } from './ratio';
import type {
    PartnerGroupPricingMarkup,
    PartnerModelGroupDefault,
    PartnerModelPricingRow,
    PartnerPriceCell,
    PartnerWholesaleAmountUnit,
} from './model-pricing-types';
import {
    loadProvisionedPartnerRoutes,
    PARTNER_AIGAS_TASK_PLUGIN_KEY,
    PARTNER_OWNER_SHARED_GROUP_RATIO,
    partnerGroupPermitted,
    partnerNativeRouteMatches,
    partnerPolicyRatioMatches,
    partnerPolicyRouteMatches,
    partnerRouteKey,
    partnerSharedGroupMatches,
} from './native-route';
import { assertPartnerPriceChangeSafe } from './pricing-request-guard';
import { markupWholesaleRatio, quotePurchaseMarkup } from './purchase-markup';
import { llmroutePricingEnabled, parseLLmRoutePricingRules } from '@/lib/newapi/llmroute-pricing';
import { parseLiveSaleOptions } from '@/lib/pricing-rules/options';
import { loadPartnerAdminPriceComparison } from './admin-price-comparison';

const partnerRateEditIdentity = {
    group_key: z.string().min(1).max(80),
    model: z.string().min(1).max(180),
    condition: z.string().max(32),
};

export const partnerRateEditSchema = z.union([
    z.strictObject({ ...partnerRateEditIdentity, ratio: ratioSchema.nullable() }),
    z.strictObject({
        ...partnerRateEditIdentity,
        price_cny_per_second: z.number().finite().positive().nullable(),
    }),
    z.strictObject({
        ...partnerRateEditIdentity,
        price_cny_per_image: z.number().finite().positive().nullable(),
    }),
]);

const fixedWholesaleAmountSchema = z
    .number()
    .finite()
    .positive()
    .lt(1e12)
    .refine((price) => Number(price.toFixed(8)) === price);

export const partnerWholesaleRateEditSchema = z.union([
    z.strictObject({ ...partnerRateEditIdentity, ratio: ratioSchema.nullable() }),
    z.strictObject({ ...partnerRateEditIdentity, price_cny_per_million_tokens: fixedWholesaleAmountSchema }),
    z.strictObject({ ...partnerRateEditIdentity, price_cny_per_second: fixedWholesaleAmountSchema.nullable() }),
    z.strictObject({ ...partnerRateEditIdentity, price_cny_per_image: fixedWholesaleAmountSchema.nullable() }),
    z.strictObject({ ...partnerRateEditIdentity, price_cny_per_call: fixedWholesaleAmountSchema }),
]);

export const partnerModelPricesSchema = z.strictObject({
    prices: z.array(partnerWholesaleRateEditSchema).min(1).max(100),
});
export const partnerModelGroupDefaultEditSchema = z.strictObject({
    group_key: partnerRateEditIdentity.group_key,
    ratio: ratioSchema.nullable(),
});
const markupPercentSchema = z
    .number()
    .finite()
    .min(0)
    .max(1000)
    .refine((value) => Number(value.toFixed(4)) === value);
export const partnerGroupMarkupEditSchema = z.strictObject({
    group_key: partnerRateEditIdentity.group_key,
    markup_percent: markupPercentSchema.nullable(),
});
export const markupSnapshotSchema = z.array(
    z.strictObject({
        model: partnerRateEditIdentity.model,
        condition: partnerRateEditIdentity.condition,
        ratio: ratioSchema,
    }),
);

type ModelRateEdit = z.infer<typeof partnerWholesaleRateEditSchema>;
type WholesaleRateEdit = z.infer<typeof partnerWholesaleRateEditSchema>;
type GroupDefaultEdit = z.infer<typeof partnerModelGroupDefaultEditSchema>;
type DB = typeof prisma | Prisma.TransactionClient;
type PriceSide = 'wholesale' | 'retail' | 'owner';
type ModelPriceChanges = Partial<Record<PriceSide, ModelRateEdit[]>>;
type GroupDefaultChanges = Partial<Record<PriceSide, GroupDefaultEdit[]>>;
type GroupMarkupEdit = z.infer<typeof partnerGroupMarkupEditSchema>;
type MarkupSnapshot = z.infer<typeof markupSnapshotSchema>;
type Rates = Record<`${PriceSide}_ratio`, number | null>;
type FixedPrice = { amount: number; unit: PartnerWholesaleAmountUnit };
type StoredRates = {
    models: Map<string, Rates>;
    wholesaleFixedPrices: Map<string, FixedPrice>;
    retailFixedPrices: Map<string, FixedPrice>;
    legacyWholesaleRatios: Map<string, number | null>;
    groups: Map<string, Rates>;
    markups: Map<string, { percent: number; ratios: Map<string, number> }>;
    retailMarkups: Map<string, number>;
};
type PriceInput = { groupKey?: string; model?: string };
export type PartnerWholesaleTier = 'A' | 'B';
const EMPTY_RATES: Rates = { wholesale_ratio: null, retail_ratio: null, owner_ratio: null };
const EMPTY_STORED_RATES: StoredRates = {
    models: new Map(),
    wholesaleFixedPrices: new Map(),
    retailFixedPrices: new Map(),
    legacyWholesaleRatios: new Map(),
    groups: new Map(),
    markups: new Map(),
    retailMarkups: new Map(),
};

const groupModelKey = (groupKey: string, model: string) => `${groupKey}\u0000${model}`;
const rateKey = (groupKey: string, model: string, condition: string) =>
    `${groupModelKey(groupKey, model)}\u0000${condition}`;
const nativeRatio = (value: number) => Number(value.toFixed(8));

function object(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function positive(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function aigasCoefficient(expression: unknown) {
    try {
        return aigasSecondPrice(expression);
    } catch {
        return null;
    }
}

type SdSpecialSpec = NonNullable<PartnerModelPricingRow['sd_special_spec']>;

function activeSdSpecialSpec(
    sku: string,
    model: NonNullable<ReturnType<typeof sdSpecialPublicModelForSku>>,
): SdSpecialSpec | null {
    for (const [resolution, spec] of sdSpecialSpecs(model)) {
        const without = spec.withoutVideo[0] === sku;
        const withVideo = spec.withVideo?.[0] === sku;
        if (without || withVideo)
            return { resolution, reference: without && withVideo ? 'any' : without ? 'without' : 'with' };
    }
    return null;
}

interface EligibleModel {
    groupKey: string;
    groupName: string;
    billingGroup: string;
    publicRatio: number;
    /** Native plugin amount before the public multiplier, independent of partner contracts. */
    nativeCallCny?: number;
    model: string;
    displayName: string;
    channelIds: number[];
    base:
        | BasePrice
        | { mode: 'component'; details: Extract<CatalogBillingDetails, { mode: 'component_token' }> }
        | {
              mode: 'video_second';
              rateCny: number;
              publicCoefficient: number;
              privatePriceReady: boolean;
              spec?: SdSpecialSpec;
          };
    basePrices: PartnerModelPricingRow['base_prices'];
    conditionCells: Array<{ condition: string; label: string; official: number; native: number }>;
    referenceSource: string | null;
    supportsGroupDefault: boolean;
    wholesaleAmountUnit?: PartnerWholesaleAmountUnit;
}

function partnerPricingGroupLabel(groupKey: string, members?: EligibleModel[]) {
    const member = members?.[0];
    return member?.groupName?.trim() || member?.billingGroup?.trim() || groupKey;
}

async function loadEligibleModels(
    db: DB,
    filter: PriceInput = {},
    policyEnabled?: boolean,
    knownChannels?: Promise<Awaited<ReturnType<typeof listChannelsForCatalogSync>>>,
): Promise<EligibleModel[]> {
    const [groups, models, options, refs, costRules, policy] = await Promise.all([
        db.channelGroup.findMany({
            where: { tenant_id: PLATFORM_TENANT_ID, enabled: true, upstream_present: true, key: filter.groupKey },
            orderBy: { tier_level: 'asc' },
        }),
        db.catalogModel.findMany({
            where: { tenant_id: PLATFORM_TENANT_ID, enabled: true, archived: false, slug: filter.model },
            select: { id: true, slug: true, display_name: true, modality: true, upstream_map: true },
            orderBy: [{ sort_order: 'asc' }, { slug: 'asc' }],
        }),
        getPricingPublishOptions(),
        db.customerOfficialReference.findMany({ where: { tenant_id: PLATFORM_TENANT_ID, tier_key: filter.groupKey } }),
        db.pricingCostRule.findMany({
            where: {
                tier: filter.groupKey,
                model: { tenant_id: PLATFORM_TENANT_ID, enabled: true, slug: filter.model },
            },
        }),
        policyEnabled ?? llmroutePricingEnabled(),
    ]);
    const references = new Map(
        refs.map((reference) => [groupModelKey(reference.tier_key, reference.model_id), reference]),
    );
    const costs = new Map(costRules.map((rule) => [groupModelKey(rule.tier, rule.model_id), rule]));
    // The same option dictionaries serve every group and model in this snapshot.
    const prices = syncPricesFromOptions(options);
    for (const [key, raw] of Object.entries(prices)) {
        if (typeof raw !== 'string') continue;
        try {
            Object.assign(prices, { [key]: syncDictionary(raw, key) });
        } catch {
            // Leave malformed options to the existing per-model validation.
        }
    }
    const pluginExpressions = syncDictionary(prices.pluginBillingExpr, 'plugin_billing_expr');
    const pluginModels = new Set(
        Object.keys(pluginExpressions).flatMap((key) => {
            const separator = key.lastIndexOf('::');
            return separator > 0 ? [key.slice(separator + 2)] : [];
        }),
    );
    const hasPluginModels = models.some((model) => pluginModels.has(model.slug));
    const pluginChannels = hasPluginModels ? await (knownChannels ?? listChannelsForCatalogSync()) : [];
    const channelsById = new Map(pluginChannels.map((channel) => [channel.id, channel]));
    const priced: EligibleModel[] = [];
    for (const group of groups) {
        const publicRatio = groupRatioOf(options, group.newapi_group);
        if (!positive(publicRatio)) continue;
        for (const model of models) {
            const mapping = object(object(model.upstream_map)?.[group.key]);
            if (
                !mapping ||
                mapping.upstream_model !== model.slug ||
                typeof mapping.channel_id !== 'number' ||
                !group.newapi_channel_ids.includes(mapping.channel_id)
            )
                continue;
            try {
                if (catalogScheduledDiscount(prices.scheduledDiscount, model.slug)) continue;
                const sdModel = sdSpecialPublicModelForSku(model.slug);
                const sdSpecial = group.newapi_group === SD_SPECIAL_GROUP && sdModel;
                const pluginModel = pluginModels.has(model.slug);
                if (model.slug === AIGAS_AUDIO_MODEL) {
                    const channel = channelsById.get(mapping.channel_id);
                    if (
                        !policy ||
                        model.modality !== 'audio' ||
                        !channel ||
                        readTaskPluginKey(channel.type, channel.setting) !== AIGAS_AUDIO_PLUGIN_KEY
                    )
                        continue;
                    const details = advancedSyncPrice(prices, model.slug, 1, AIGAS_AUDIO_PLUGIN_KEY)?.price
                        ?.billing_details;
                    if (
                        details?.mode !== 'media' ||
                        details.unit !== 'cny_per_request' ||
                        !positive(details.default_price)
                    )
                        continue;
                    const partnerBase = Number(group.partner_call_base_cny ?? details.default_price);
                    if (!positive(partnerBase) || !positive(BASE_FX)) continue;
                    const base = { mode: 'per_call' as const, price: partnerBase / BASE_FX };
                    priced.push({
                        nativeCallCny: details.default_price,
                        groupKey: group.key,
                        groupName: group.display_name,
                        billingGroup: group.newapi_group,
                        publicRatio,
                        model: model.slug,
                        displayName: model.display_name,
                        channelIds: [mapping.channel_id],
                        base,
                        basePrices: flattenBase(base, BASE_FX).cells,
                        conditionCells: [],
                        referenceSource: null,
                        supportsGroupDefault: true,
                        wholesaleAmountUnit: 'call',
                    });
                    continue;
                }
                if (pluginModel) {
                    const sourceChannel = channelsById.get(mapping.channel_id);
                    const pluginKey = sourceChannel
                        ? readTaskPluginKey(sourceChannel.type, sourceChannel.setting)
                        : undefined;
                    const expression = pluginKey ? pluginExpressions[`${pluginKey}::${model.slug}`] : undefined;
                    let publicCoefficient: number | null = null;
                    try {
                        publicCoefficient = pluginSecondPrice(expression);
                    } catch {
                        continue;
                    }
                    const spec = sdSpecial ? activeSdSpecialSpec(model.slug, sdModel) : undefined;
                    if ((sdSpecial && !spec) || !positive(BASE_FX)) continue;

                    // Partner private billing is available only for the existing, explicitly verified AIGAS route.
                    const rateCny = BASE_FX;
                    const privateCoefficient = sdSpecial
                        ? aigasCoefficient(pluginExpressions[`${PARTNER_AIGAS_TASK_PLUGIN_KEY}::${model.slug}`])
                        : null;
                    priced.push({
                        groupKey: group.key,
                        groupName: group.display_name,
                        billingGroup: group.newapi_group,
                        publicRatio,
                        model: model.slug,
                        displayName: sdSpecial ? sdModel : model.display_name,
                        channelIds: [mapping.channel_id],
                        base: {
                            mode: 'video_second',
                            rateCny,
                            publicCoefficient,
                            privatePriceReady: privateCoefficient === 1,
                            ...(spec && { spec }),
                        },
                        basePrices: [{ key: 'second', label: '', unit: 'second', amount: rateCny }],
                        conditionCells: [],
                        referenceSource: null,
                        supportsGroupDefault: false,
                        wholesaleAmountUnit: 'second',
                    });
                    continue;
                }
                // The native component-token expression bills text and image tokens independently.
                // A single group multiplier scales all verified components.
                if (policy) {
                    const advanced = advancedSyncPrice(prices, model.slug, 1, undefined, group.newapi_group)?.price
                        ?.billing_details;
                    if (advanced?.mode === 'component_token' && !advanced.scheduled_discount) {
                        const labels: Record<string, string> = {
                            input: '输入',
                            output: '输出',
                            cache_read: '缓存读取',
                            image_input: '图片输入',
                            image_cache_read: '图片缓存读取',
                        };
                        const basePrices: PartnerModelPricingRow['base_prices'] = Object.entries(
                            advanced.rates,
                        ).flatMap(([key, amount]) =>
                            amount == null ? [] : [{ key, label: labels[key], amount, unit: 'million_tokens' }],
                        );
                        if (basePrices.some((cell) => positive(cell.amount))) {
                            priced.push({
                                groupKey: group.key,
                                groupName: group.display_name,
                                billingGroup: group.newapi_group,
                                publicRatio,
                                model: model.slug,
                                displayName: model.display_name,
                                channelIds: group.newapi_channel_ids,
                                base: { mode: 'component', details: advanced },
                                basePrices,
                                conditionCells: [],
                                referenceSource: null,
                                supportsGroupDefault: true,
                            });
                        }
                        continue;
                    }
                }
                const base = readBasePrice(options, model.slug, group.newapi_group);
                if (!base) continue;
                if (base.mode === 'image_resolution') {
                    if (!policy || model.modality !== 'image') continue;
                    const conditionCells = base.cells.map((cell) => {
                        const amount = roundPrice(cell.price * BASE_FX);
                        return {
                            condition: cell.resolution.toLowerCase(),
                            label: cell.resolution,
                            official: amount,
                            native: amount,
                        };
                    });
                    if (!conditionCells.every((cell) => positive(cell.native))) continue;
                    priced.push({
                        groupKey: group.key,
                        groupName: group.display_name,
                        billingGroup: group.newapi_group,
                        publicRatio,
                        model: model.slug,
                        displayName: model.display_name,
                        channelIds: group.newapi_channel_ids,
                        base,
                        basePrices: [],
                        conditionCells,
                        referenceSource: null,
                        supportsGroupDefault: true,
                        wholesaleAmountUnit: 'image',
                    });
                    continue;
                }
                const flat = flattenBase(base, BASE_FX);
                if (!flat.cells.some((cell) => positive(cell.amount))) continue;
                const key = groupModelKey(group.key, model.id);
                const reference = references.get(key);
                const rule = costs.get(key);
                const parsed =
                    rule?.channel_id === mapping.channel_id && rule.upstream_model === model.slug
                        ? pricingCostConfigSchema.safeParse(rule.config)
                        : null;
                const storedVideo = parsed?.success ? videoQuoteFromCostConfig(parsed.data, model.slug) : null;
                let conditionCells: EligibleModel['conditionCells'] = [];
                let referenceSource: string | null = null;
                if (base.mode === 'video_token') {
                    let official: Map<string, number>;
                    if (reference) {
                        if (reference.shape !== flat.shape || !Array.isArray(reference.cells)) continue;
                        official = new Map(
                            reference.cells.flatMap((raw) => {
                                const cell = object(raw);
                                return typeof cell?.key === 'string' && positive(cell.official_cny)
                                    ? [[cell.key, cell.official_cny] as const]
                                    : [];
                            }),
                        );
                        referenceSource = reference.source_note;
                    } else if (storedVideo) {
                        official = new Map(storedVideo.official.map((cell) => [videoTokenKey(cell), cell.price]));
                        referenceSource = '已保存的视频官方价格矩阵';
                    } else {
                        official = new Map(
                            base.cells.flatMap((cell) => {
                                const amount = arkOfficialPrice(
                                    model.slug,
                                    cell.resolution,
                                    cell.video_input === 'video',
                                );
                                return positive(amount) ? [[videoTokenKey(cell), amount] as const] : [];
                            }),
                        );
                        referenceSource = '火山方舟官方价格基准';
                    }
                    if (flat.cells.some((cell) => !positive(official.get(cell.key)) || !positive(cell.amount)))
                        continue;
                    conditionCells = flat.cells.map((cell) => ({
                        condition: cell.key,
                        label: cell.label,
                        official: official.get(cell.key)!,
                        native: cell.amount,
                    }));
                }
                priced.push({
                    groupKey: group.key,
                    groupName: group.display_name,
                    billingGroup: group.newapi_group,
                    publicRatio,
                    model: model.slug,
                    displayName: model.display_name,
                    channelIds: group.newapi_channel_ids,
                    base,
                    basePrices:
                        base.mode === 'per_call' && base.unit === 'image'
                            ? flat.cells.map((cell) => ({ ...cell, unit: 'image' as const }))
                            : flat.cells,
                    conditionCells,
                    referenceSource,
                    supportsGroupDefault:
                        policy || (model.modality === 'chat' && (base.mode === 'token' || base.mode === 'tiered')),
                    ...(base.mode === 'video_token' && { wholesaleAmountUnit: 'million_tokens' as const }),
                    ...(base.mode === 'per_call' && {
                        wholesaleAmountUnit: model.modality === 'image' ? ('image' as const) : ('call' as const),
                    }),
                });
            } catch {
                // The model cannot be offered until its active pricing formula is understood.
                continue;
            }
        }
    }
    return priced;
}

function numericRates(row: Record<keyof Rates, Prisma.Decimal | null>): Rates {
    return {
        wholesale_ratio: row.wholesale_ratio == null ? null : Number(row.wholesale_ratio),
        retail_ratio: row.retail_ratio == null ? null : Number(row.retail_ratio),
        owner_ratio: row.owner_ratio == null ? null : Number(row.owner_ratio),
    };
}

function fixedPrices(
    rows: Array<{
        group_key: string;
        model: string;
        condition: string;
        wholesale_fixed_cny?: Prisma.Decimal | null;
        wholesale_fixed_unit?: string | null;
        retail_fixed_cny?: Prisma.Decimal | null;
        retail_fixed_unit?: string | null;
    }>,
    side: 'wholesale' | 'retail',
): Map<string, FixedPrice> {
    return new Map(
        rows.flatMap((row) => {
            const amount = row[`${side}_fixed_cny`];
            const unit = row[`${side}_fixed_unit`];
            return amount == null || unit == null
                ? []
                : [
                      [
                          rateKey(row.group_key, row.model, row.condition),
                          { amount: Number(amount), unit: unit as PartnerWholesaleAmountUnit },
                      ],
                  ];
        }),
    );
}

async function partnerWholesaleTier(db: DB, tenantId: string): Promise<PartnerWholesaleTier> {
    const tenant = await db.tenant.findUnique({
        where: { id: tenantId },
        select: { partner_wholesale_tier: true },
    });
    return tenant?.partner_wholesale_tier ?? 'A';
}

async function loadRates(
    db: DB,
    tenantId: string,
    filter: PriceInput = {},
    tierOverride?: PartnerWholesaleTier,
): Promise<StoredRates> {
    const tier = tierOverride ?? (await partnerWholesaleTier(db, tenantId));
    const [rows, groups, templateModels, templateGroups] = await Promise.all([
        db.partnerModelPrice.findMany({
            where: { tenant_id: tenantId, group_key: filter.groupKey, model: filter.model },
        }),
        db.partnerModelGroupDefault.findMany({ where: { tenant_id: tenantId, group_key: filter.groupKey } }),
        db.partnerWholesaleTierModelPrice.findMany({
            where: { tier, group_key: filter.groupKey, model: filter.model },
        }),
        db.partnerWholesaleTierGroupDefault.findMany({ where: { tier, group_key: filter.groupKey } }),
    ]);
    const tenantModels = new Map(
        rows.map((row) => [rateKey(row.group_key, row.model, row.condition), numericRates(row)]),
    );
    const wholesaleModels = new Map(
        templateModels.map((row) => [
            rateKey(row.group_key, row.model, row.condition),
            row.wholesale_ratio == null ? null : Number(row.wholesale_ratio),
        ]),
    );
    const models = new Map<string, Rates>();
    for (const key of new Set([...tenantModels.keys(), ...wholesaleModels.keys()])) {
        const tenantRates = tenantModels.get(key) ?? EMPTY_RATES;
        models.set(key, {
            wholesale_ratio: wholesaleModels.get(key) ?? null,
            retail_ratio: tenantRates.retail_ratio,
            owner_ratio: tenantRates.owner_ratio,
        });
    }
    const tenantGroups = new Map(groups.map((row) => [row.group_key, numericRates(row)]));
    const wholesaleGroups = new Map(
        templateGroups.map((row) => [row.group_key, row.wholesale_ratio == null ? null : Number(row.wholesale_ratio)]),
    );
    const mergedGroups = new Map<string, Rates>();
    for (const key of new Set([...tenantGroups.keys(), ...wholesaleGroups.keys()])) {
        const tenantRates = tenantGroups.get(key) ?? EMPTY_RATES;
        mergedGroups.set(key, {
            wholesale_ratio: wholesaleGroups.get(key) ?? null,
            retail_ratio: tenantRates.retail_ratio,
            owner_ratio: tenantRates.owner_ratio,
        });
    }
    const markups: StoredRates['markups'] = new Map();
    const retailMarkups: StoredRates['retailMarkups'] = new Map();
    for (const row of groups) {
        if (row.retail_markup_percent != null) retailMarkups.set(row.group_key, Number(row.retail_markup_percent));
    }
    for (const row of templateGroups) {
        if (row.purchase_markup_percent == null) continue;
        const snapshot = markupSnapshotSchema.safeParse(row.purchase_markup_ratios);
        markups.set(row.group_key, {
            percent: Number(row.purchase_markup_percent),
            ratios: new Map(
                (snapshot.data ?? []).map((entry) => [
                    rateKey(row.group_key, entry.model, entry.condition),
                    entry.ratio,
                ]),
            ),
        });
    }
    return {
        models,
        wholesaleFixedPrices: fixedPrices(templateModels, 'wholesale'),
        retailFixedPrices: fixedPrices(rows, 'retail'),
        legacyWholesaleRatios: new Map([...tenantModels].map(([key, rates]) => [key, rates.wholesale_ratio])),
        groups: mergedGroups,
        markups,
        retailMarkups,
    };
}

async function loadWholesaleTemplateRates(
    db: DB,
    tier: PartnerWholesaleTier,
    filter: PriceInput = {},
): Promise<StoredRates> {
    const [models, groups] = await Promise.all([
        db.partnerWholesaleTierModelPrice.findMany({
            where: { tier, group_key: filter.groupKey, model: filter.model },
        }),
        db.partnerWholesaleTierGroupDefault.findMany({ where: { tier, group_key: filter.groupKey } }),
    ]);
    const modelRates = new Map<string, Rates>(
        models.map((row) => [
            rateKey(row.group_key, row.model, row.condition),
            { ...EMPTY_RATES, wholesale_ratio: row.wholesale_ratio == null ? null : Number(row.wholesale_ratio) },
        ]),
    );
    const groupRates = new Map<string, Rates>(
        groups.map((row) => [
            row.group_key,
            { ...EMPTY_RATES, wholesale_ratio: row.wholesale_ratio == null ? null : Number(row.wholesale_ratio) },
        ]),
    );
    const markups: StoredRates['markups'] = new Map();
    for (const row of groups) {
        if (row.purchase_markup_percent == null) continue;
        const snapshot = markupSnapshotSchema.safeParse(row.purchase_markup_ratios);
        markups.set(row.group_key, {
            percent: Number(row.purchase_markup_percent),
            ratios: new Map(
                (snapshot.data ?? []).map((entry) => [
                    rateKey(row.group_key, entry.model, entry.condition),
                    entry.ratio,
                ]),
            ),
        });
    }
    return {
        models: modelRates,
        wholesaleFixedPrices: fixedPrices(models, 'wholesale'),
        retailFixedPrices: new Map(),
        legacyWholesaleRatios: new Map(),
        groups: groupRates,
        markups,
        retailMarkups: new Map(),
    };
}

function mergeWholesaleTemplateRates(template: StoredRates, partner: StoredRates): StoredRates {
    const models = new Map<string, Rates>();
    for (const key of new Set([...template.models.keys(), ...partner.models.keys()])) {
        const templateRates = template.models.get(key) ?? EMPTY_RATES;
        const partnerRates = partner.models.get(key) ?? EMPTY_RATES;
        models.set(key, {
            wholesale_ratio: templateRates.wholesale_ratio,
            retail_ratio: partnerRates.retail_ratio,
            owner_ratio: partnerRates.owner_ratio,
        });
    }
    const groups = new Map<string, Rates>();
    for (const key of new Set([...template.groups.keys(), ...partner.groups.keys()])) {
        const templateRates = template.groups.get(key) ?? EMPTY_RATES;
        const partnerRates = partner.groups.get(key) ?? EMPTY_RATES;
        groups.set(key, {
            wholesale_ratio: templateRates.wholesale_ratio,
            retail_ratio: partnerRates.retail_ratio,
            owner_ratio: partnerRates.owner_ratio,
        });
    }
    return {
        models,
        wholesaleFixedPrices: template.wholesaleFixedPrices,
        retailFixedPrices: partner.retailFixedPrices,
        legacyWholesaleRatios: partner.legacyWholesaleRatios,
        groups,
        markups: template.markups,
        retailMarkups: partner.retailMarkups,
    };
}

function fixedWholesaleBase(model: EligibleModel, condition: string): number | undefined {
    if (model.conditionCells.length) return model.conditionCells.find((cell) => cell.condition === condition)?.official;
    if (condition) return undefined;
    if (model.base.mode === 'video_second') return model.base.rateCny;
    if (model.base.mode === 'per_call') return model.basePrices[0]?.amount;
    return undefined;
}

function fixedWholesaleRatio(model: EligibleModel, condition: string, price: FixedPrice | undefined) {
    const base = fixedWholesaleBase(model, condition);
    return price && price.unit === model.wholesaleAmountUnit && positive(base) ? price.amount / base : null;
}

function cellRates(model: EligibleModel, condition: string, rates: StoredRates) {
    const key = rateKey(model.groupKey, model.model, condition);
    const modelKey = rateKey(model.groupKey, model.model, '');
    const own = rates.models.get(key);
    const fallback = rates.models.get(modelKey);
    const defaults = model.supportsGroupDefault ? rates.groups.get(model.groupKey) : undefined;
    const manualRate = (side: 'wholesale' | 'retail') => {
        const amounts = side === 'wholesale' ? rates.wholesaleFixedPrices : rates.retailFixedPrices;
        const fixedPrice = amounts.get(key);
        const inheritedFixedPrice = amounts.get(modelKey);
        const ownRate = fixedPrice
            ? fixedWholesaleRatio(model, condition, fixedPrice)
            : (own?.[`${side}_ratio`] ?? null);
        const inheritedRate = inheritedFixedPrice
            ? fixedWholesaleRatio(model, condition, inheritedFixedPrice)
            : fallback?.[`${side}_ratio`];
        const selectedFixed = fixedPrice ?? (ownRate == null ? inheritedFixedPrice : undefined);
        const incompatibleFixed = selectedFixed != null && selectedFixed.unit !== model.wholesaleAmountUnit;
        return { fixedPrice, ownRate, manual: ownRate ?? inheritedRate, incompatibleFixed };
    };
    const wholesaleRate = manualRate('wholesale');
    const retailRate = manualRate('retail');
    const markup = rates.markups.get(model.groupKey);
    const calculated = markup?.ratios.get(key);
    const wholesale = wholesaleRate.incompatibleFixed
        ? null
        : (wholesaleRate.manual ?? (markup ? calculated : defaults?.wholesale_ratio) ?? null);
    const retailMarkup = rates.retailMarkups.get(model.groupKey);
    const retailMarkupRatio = retailMarkup == null ? null : markupWholesaleRatio(wholesale, retailMarkup);
    return {
        wholesale_ratio: wholesaleRate.ownRate,
        ...(wholesaleRate.fixedPrice && {
            wholesale_fixed_cny: wholesaleRate.fixedPrice.amount,
            wholesale_fixed_unit: wholesaleRate.fixedPrice.unit,
        }),
        retail_ratio: retailRate.ownRate,
        ...(retailRate.fixedPrice && {
            retail_fixed_cny: retailRate.fixedPrice.amount,
            retail_fixed_unit: retailRate.fixedPrice.unit,
        }),
        owner_ratio: own?.owner_ratio ?? null,
        effective_wholesale_ratio: wholesale,
        ...(!wholesaleRate.incompatibleFixed &&
            wholesaleRate.manual == null &&
            calculated != null && { wholesale_source: 'purchase_markup' as const }),
        effective_retail_ratio: retailRate.incompatibleFixed
            ? null
            : (retailRate.manual ?? (retailMarkup == null ? defaults?.retail_ratio : retailMarkupRatio) ?? null),
        ...(retailMarkupRatio != null && { retail_markup_ratio: retailMarkupRatio }),
        effective_owner_ratio: own?.owner_ratio ?? fallback?.owner_ratio ?? defaults?.owner_ratio ?? wholesale,
    };
}

function effectiveCallRates(cell: ReturnType<typeof cellRates>, forOwner: boolean) {
    if (forOwner) {
        const cost = cell.effective_owner_ratio;
        return cost == null ? null : { cost, charge: cost };
    }
    const cost = cell.effective_wholesale_ratio;
    const charge = cell.effective_retail_ratio;
    return cost == null || charge == null || charge < cost ? null : { cost, charge };
}

function listCells(model: EligibleModel, stored: StoredRates): PartnerPriceCell[] {
    return [
        { condition: '', label: '整模型', base_cny: null, ...cellRates(model, '', stored) },
        ...model.conditionCells.map((cell) => ({
            condition: cell.condition,
            label: cell.label,
            base_cny: cell.official,
            ...cellRates(model, cell.condition, stored),
        })),
    ];
}

function modelBasis(model: EligibleModel): PartnerModelPricingRow['basis'] {
    if (model.base.mode === 'video_second') return 'fixed_video_second';
    if (model.base.mode === 'image_resolution') return 'image_resolution';
    return model.conditionCells.length ? 'official_video_token' : 'native';
}

function pricingRow(model: EligibleModel, cells: PartnerPriceCell[]): PartnerModelPricingRow {
    return {
        group_key: model.groupKey,
        group_name: model.groupName,
        billing_group: model.billingGroup,
        model: model.model,
        display_name: model.displayName,
        basis: modelBasis(model),
        reference_source: model.referenceSource,
        supports_group_default: model.supportsGroupDefault,
        ...(model.wholesaleAmountUnit && { wholesale_amount_unit: model.wholesaleAmountUnit }),
        ...(model.base.mode === 'video_second' && {
            ...(model.base.spec && { sd_special_spec: model.base.spec }),
            fixed_second_platform_base_cny: model.base.rateCny * model.base.publicCoefficient,
        }),
        base_prices: model.conditionCells.length ? [] : model.basePrices,
        cells,
    };
}

async function loadPurchaseMarkupSource(models: EligibleModel[], groupKeys: Set<string>) {
    const rows = models
        .filter((model) => groupKeys.has(model.groupKey))
        .map((model) => pricingRow(model, listCells(model, EMPTY_STORED_RATES)));
    const { model_comparisons: comparisons } = await loadPartnerAdminPriceComparison(
        { role: 'superadmin', tenant_id: null, user: null, viaBreakGlass: false },
        rows,
        { requirePurchasePrices: true },
    );
    return { rows, comparisons };
}

function markupSnapshot(
    source: Awaited<ReturnType<typeof loadPurchaseMarkupSource>>,
    groupKey: string,
    percent: number,
) {
    return quotePurchaseMarkup(
        source.rows.filter((row) => row.group_key === groupKey),
        source.comparisons,
        percent,
    )
        .flatMap(({ model, condition, ratio }) => (ratio == null ? [] : [{ model, condition, ratio }]))
        .sort((a, b) => a.model.localeCompare(b.model) || a.condition.localeCompare(b.condition));
}

/**
 * 公共分组计费：档次的 newapi_group 本身就是一个公开计费分组时，不再要求预置 pp- 私有分组。
 * 客户侧倍率只能是该档次的统一零售倍率（GroupGroupRatio 一行只能一个价），由同步按档次选定，
 * 与之不同的单模型零售价需要私有分组，判为未发布（fail closed）。
 * 自用侧与零售价解耦：new-api 里恒为 1（只是余额闸门），真实采购成本由账本按 quote 记录。
 */
function sharedCandidate(model: EligibleModel, routes: ReturnType<typeof loadProvisionedPartnerRoutes>): boolean {
    return (
        model.supportsGroupDefault &&
        !model.conditionCells.length &&
        !routes.has(partnerRouteKey(model.groupKey, model.model, ''))
    );
}

/** Convert the Portal tariff to the actual new-api formula coefficient. */
function nativePriceFactor(model: EligibleModel, condition: string, policy: boolean): number {
    if (model.nativeCallCny && model.base.mode === 'per_call')
        return (model.base.price * BASE_FX) / model.nativeCallCny;
    if (model.base.mode === 'video_second') return policy ? 1 / model.base.publicCoefficient : 1;
    const conditionPrice = model.conditionCells.find((cell) => cell.condition === condition);
    return conditionPrice ? conditionPrice.official / conditionPrice.native : 1;
}

export async function loadPartnerNativePriceCells(tenantId: string, policyEnabled?: boolean) {
    const stored = await loadRates(prisma, tenantId);
    if (!stored.models.size && !stored.groups.size) return [];
    const policy = policyEnabled ?? (await llmroutePricingEnabled());
    const routes = policy ? new Map() : loadProvisionedPartnerRoutes();
    return (await loadEligibleModels(prisma, {}, policy)).flatMap((model) => {
        if (
            !policy &&
            model.base.mode === 'video_second' &&
            (!model.base.privatePriceReady || !routes.has(partnerRouteKey(model.groupKey, model.model, '')))
        )
            return [];
        const shared = !policy && sharedCandidate(model, routes);
        const conditions = model.conditionCells.length ? model.conditionCells.map((cell) => cell.condition) : [''];
        return conditions.flatMap((condition) => {
            const cell = cellRates(model, condition, stored);
            const owner = effectiveCallRates(cell, true);
            const customer = effectiveCallRates(cell, false);
            if (!owner && !customer) return [];
            const factor = nativePriceFactor(model, condition, policy);
            return [
                {
                    groupKey: model.groupKey,
                    model: model.model,
                    condition,
                    shared,
                    ...(policy && { policy: true }),
                    /** 零售价来自档次设置（默认零售价或零售加价），而不是单模型零售价。 */
                    inherited: cell.retail_ratio == null,
                    sourceGroup: model.billingGroup,
                    sourceChannelIds: model.channelIds,
                    owner: owner
                        ? shared
                            ? PARTNER_OWNER_SHARED_GROUP_RATIO
                            : nativeRatio(factor * owner.charge)
                        : null,
                    retail: customer ? nativeRatio(factor * customer.charge) : null,
                },
            ];
        });
    });
}

/** Keys are model slug followed by tier key, as in customer official quotes. */
export async function loadPartnerModelQuotes(tenantId: string, { forOwner = false }: { forOwner?: boolean } = {}) {
    const stored = await loadRates(prisma, tenantId);
    const prices = new Map<string, TierPricing>();
    const ratios = new Map<string, number>();
    const configured = new Set(
        [...stored.models.keys()].map((key) => {
            const [tier, model] = key.split('\u0000');
            return groupModelKey(model, tier);
        }),
    );
    const openTiers = new Set<string>();
    const result = { prices, ratios, configured, openTiers };
    if (!stored.models.size && !stored.groups.size) return result;
    const policy = await llmroutePricingEnabled();
    const routes = policy ? new Map() : loadProvisionedPartnerRoutes();
    const channelsPromise = listChannelsForCatalogSync();
    const [models, options, channels, tenant] = await Promise.all([
        loadEligibleModels(prisma, {}, policy, channelsPromise),
        getSaleRuleOptions(),
        channelsPromise,
        prisma.tenant.findUnique({ where: { id: tenantId }, select: { partner_price_sync_pending: true } }),
    ]);
    const live = parseLiveSaleOptions(options);
    if (!tenant || tenant.partner_price_sync_pending || live.diagnostics.length) return result;
    const rules = policy ? parseLLmRoutePricingRules(options) : null;
    const nativeUserGroup = forOwner ? partnerOwnerUserGroup(tenantId) : partnerUserGroup(tenantId);
    const permissions = live.specialUsable[nativeUserGroup] ?? {};
    const published = (model: EligibleModel, condition: string, ratio: number) => {
        if (rules) {
            return (
                partnerPolicyRatioMatches(rules, nativeUserGroup, model.billingGroup, model.model, condition, ratio) &&
                partnerGroupPermitted(permissions, live.usableGroups, model.billingGroup) &&
                partnerPolicyRouteMatches({
                    group: model.billingGroup,
                    model: model.model,
                    condition,
                    channelIds: model.channelIds,
                    channels,
                    groupRatio: live.groupRatio,
                })
            );
        }
        const route = routes.get(partnerRouteKey(model.groupKey, model.model, condition));
        if (!route) return false;
        const { billingGroup } = route;
        return (
            live.groupGroupRatio[nativeUserGroup]?.[billingGroup] === ratio &&
            !Object.hasOwn(permissions, `-:${billingGroup}`) &&
            (Object.hasOwn(permissions, `+:${billingGroup}`) || Object.hasOwn(permissions, billingGroup)) &&
            partnerNativeRouteMatches({
                route,
                sourceGroup: model.billingGroup,
                sourceChannelIds: model.channelIds,
                channels,
                groupRatio: live.groupRatio,
                usableGroups: live.usableGroups,
            })
        );
    };
    const publishedShared = (model: EligibleModel, ratio: number) =>
        live.groupGroupRatio[nativeUserGroup]?.[model.billingGroup] === ratio &&
        partnerGroupPermitted(permissions, live.usableGroups, model.billingGroup) &&
        partnerSharedGroupMatches({
            group: model.billingGroup,
            model: model.model,
            channelIds: model.channelIds,
            channels,
            groupRatio: live.groupRatio,
        });
    for (const model of models) {
        const key = groupModelKey(model.model, model.groupKey);
        if (
            (model.supportsGroupDefault || policy || stored.markups.has(model.groupKey)) &&
            stored.groups.has(model.groupKey)
        )
            configured.add(key);
        if (!configured.has(key)) continue;
        const shared = !policy && sharedCandidate(model, routes);
        if (model.base.mode === 'video_second') {
            if (!policy && !model.base.privatePriceReady) continue;
            const rates = effectiveCallRates(cellRates(model, '', stored), forOwner);
            if (!rates || !published(model, '', nativeRatio(nativePriceFactor(model, '', policy) * rates.charge)))
                continue;
            prices.set(key, {
                input_cny_per_1m: null,
                output_cny_per_1m: null,
                per_image_cny: null,
                billing_details: {
                    version: 1,
                    mode: 'media',
                    unit: 'cny_per_second',
                    default_price: scalePricingAmount(model.base.rateCny, rates.charge),
                    resolution_prices: {},
                },
            });
            ratios.set(key, rates.charge);
            openTiers.add(model.groupKey);
            continue;
        }
        if (model.base.mode === 'component') {
            const rates = effectiveCallRates(cellRates(model, '', stored), forOwner);
            if (!rates || !published(model, '', nativeRatio(rates.charge))) continue;
            const details = scaleCatalogBillingDetails(model.base.details, rates.charge);
            if (details.mode !== 'component_token') continue;
            prices.set(key, {
                input_cny_per_1m: details.rates.input,
                output_cny_per_1m: details.rates.output,
                per_image_cny: null,
                billing_details: details,
            });
            ratios.set(key, rates.charge);
            openTiers.add(model.groupKey);
            continue;
        }
        if (model.base.mode === 'image_resolution') {
            const resolutionPrices = Object.fromEntries(
                model.conditionCells.flatMap((cell) => {
                    const rates = effectiveCallRates(cellRates(model, cell.condition, stored), forOwner);
                    if (!rates || !published(model, cell.condition, nativeRatio(rates.charge))) return [];
                    return [[cell.label, scalePricingAmount(cell.native, rates.charge)]];
                }),
            );
            if (!Object.keys(resolutionPrices).length) continue;
            prices.set(key, {
                input_cny_per_1m: null,
                output_cny_per_1m: null,
                per_image_cny: null,
                billing_details: {
                    version: 1,
                    mode: 'media',
                    unit: 'cny_per_image',
                    default_price: null,
                    resolution_prices: resolutionPrices,
                },
            });
            openTiers.add(model.groupKey);
            continue;
        }
        const { input_cny_per_1m, output_cny_per_1m, per_image_cny, billing_details } = customerPrice(model.base, 1);
        if (billing_details?.mode === 'video_token') {
            const available = new Map(
                model.conditionCells.flatMap((cell) => {
                    const rates = effectiveCallRates(cellRates(model, cell.condition, stored), forOwner);
                    return rates &&
                        published(model, cell.condition, nativeRatio((cell.official / cell.native) * rates.charge))
                        ? [[cell.condition, roundPrice(cell.official * rates.charge)] as const]
                        : [];
                }),
            );
            const cells = billing_details.cells.flatMap((cell) => {
                const price = available.get(videoTokenKey(cell));
                return price === undefined ? [] : [{ ...cell, price }];
            });
            if (!cells.length) continue;
            prices.set(key, {
                input_cny_per_1m,
                output_cny_per_1m,
                per_image_cny,
                billing_details: { ...billing_details, cells },
            });
        } else {
            const rates = effectiveCallRates(cellRates(model, '', stored), forOwner);
            if (!rates) continue;
            const ready = shared
                ? publishedShared(model, forOwner ? PARTNER_OWNER_SHARED_GROUP_RATIO : nativeRatio(rates.charge))
                : published(model, '', nativeRatio(nativePriceFactor(model, '', policy) * rates.charge));
            if (!ready) continue;
            const { billing_details: details, ...amounts } = customerPrice(model.base, rates.charge);
            if (model.model === AIGAS_AUDIO_MODEL && model.base.mode === 'per_call') {
                prices.set(key, {
                    input_cny_per_1m: null,
                    output_cny_per_1m: null,
                    per_image_cny: null,
                    billing_details: {
                        version: 1,
                        mode: 'media',
                        unit: 'cny_per_request',
                        default_price: scalePricingAmount(model.base.price * BASE_FX, rates.charge),
                        resolution_prices: {},
                    },
                });
            } else {
                prices.set(key, { ...amounts, ...(details ? { billing_details: details } : {}) });
            }
            ratios.set(key, rates.charge);
        }
        openTiers.add(model.groupKey);
    }
    return result;
}

export async function listPartnerModelPrices(
    tenantId: string,
    side: 'wholesale' | 'retail',
    tierOverride?: PartnerWholesaleTier,
) {
    const policy = await llmroutePricingEnabled();
    const routes = policy ? new Map() : loadProvisionedPartnerRoutes();
    const channelsPromise = listChannelsForCatalogSync();
    const [models, stored, channels, options] = await Promise.all([
        loadEligibleModels(prisma, {}, policy, channelsPromise),
        loadRates(prisma, tenantId, {}, tierOverride),
        channelsPromise,
        getSaleRuleOptions(),
    ]);
    const live = parseLiveSaleOptions(options);
    const rules = policy ? parseLLmRoutePricingRules(options) : null;
    const nativeUserGroup = side === 'retail' ? partnerUserGroup(tenantId) : partnerOwnerUserGroup(tenantId);
    const permissions = live.specialUsable[nativeUserGroup] ?? {};
    return models.flatMap((model): PartnerModelPricingRow[] => {
        const shared = !policy && sharedCandidate(model, routes);
        const cells = listCells(model, stored).map((cell) => {
            if (!cell.condition && model.conditionCells.length) return cell;
            const route = routes.get(partnerRouteKey(model.groupKey, model.model, cell.condition));
            const sharedCell = shared && !cell.condition;
            const expected =
                side === 'retail'
                    ? cell.effective_retail_ratio == null
                        ? null
                        : nativeRatio(cell.effective_retail_ratio)
                    : cell.effective_owner_ratio == null
                      ? null
                      : PARTNER_OWNER_SHARED_GROUP_RATIO;
            const effective = side === 'retail' ? effectiveCallRates(cell, false) : effectiveCallRates(cell, true);
            const routeReadyByPolicy =
                rules &&
                effective &&
                partnerPolicyRatioMatches(
                    rules,
                    nativeUserGroup,
                    model.billingGroup,
                    model.model,
                    cell.condition,
                    nativeRatio(nativePriceFactor(model, cell.condition, policy) * effective.charge),
                ) &&
                partnerGroupPermitted(permissions, live.usableGroups, model.billingGroup) &&
                partnerPolicyRouteMatches({
                    group: model.billingGroup,
                    model: model.model,
                    condition: cell.condition,
                    channelIds: model.channelIds,
                    channels,
                    groupRatio: live.groupRatio,
                });
            const route_ready = Boolean(
                !live.diagnostics.length &&
                (policy
                    ? routeReadyByPolicy
                    : sharedCell
                      ? expected != null &&
                        live.groupGroupRatio[nativeUserGroup]?.[model.billingGroup] === expected &&
                        partnerGroupPermitted(permissions, live.usableGroups, model.billingGroup) &&
                        partnerSharedGroupMatches({
                            group: model.billingGroup,
                            model: model.model,
                            channelIds: model.channelIds,
                            channels,
                            groupRatio: live.groupRatio,
                        })
                      : route &&
                        (model.base.mode !== 'video_second' || model.base.privatePriceReady) &&
                        partnerNativeRouteMatches({
                            route,
                            sourceGroup: model.billingGroup,
                            sourceChannelIds: model.channelIds,
                            channels,
                            groupRatio: live.groupRatio,
                            usableGroups: live.usableGroups,
                        })),
            );
            const automaticRate = stored.markups
                .get(model.groupKey)
                ?.ratios.get(rateKey(model.groupKey, model.model, cell.condition));
            return {
                ...cell,
                route_ready,
                ...(side === 'wholesale' && automaticRate != null && { purchase_markup_ratio: automaticRate }),
            };
        });
        if (
            side === 'retail' &&
            !cells.some((cell) => cell.effective_owner_ratio != null || cell.effective_wholesale_ratio != null)
        )
            return [];
        return [pricingRow(model, cells)];
    });
}

export async function listPartnerModelGroupDefaults(
    tenantId: string,
    side: 'wholesale' | 'retail' = 'wholesale',
    tierOverride?: PartnerWholesaleTier,
): Promise<PartnerModelGroupDefault[]> {
    const [models, stored] = await Promise.all([
        loadEligibleModels(prisma),
        loadRates(prisma, tenantId, {}, tierOverride),
    ]);
    const groups = new Map(
        models
            .filter((model) => model.supportsGroupDefault)
            .map((model) => [model.groupKey, { group_name: model.groupName, billing_group: model.billingGroup }]),
    );
    const rates = new Map<string, Rates>(stored.groups);
    const remainingKeys: string[] = [];
    for (const [groupKey, defaults] of rates) {
        if (side === 'retail' && stored.markups.has(groupKey)) defaults.wholesale_ratio = null;
        if (!groups.has(groupKey) && Object.values(defaults).some((rate) => rate != null)) remainingKeys.push(groupKey);
    }
    const savedGroups = await loadPartnerPricingGroupLabels(remainingKeys);
    for (const key of remainingKeys) {
        // Keep historical rows for audit, but do not expose a saved default for a
        // group that is no longer enabled or present upstream.  Such rows are
        // otherwise resurrected by the pricing editor as an editable tier.
        const group = savedGroups.get(key);
        if (group) groups.set(key, group);
    }
    return [...groups].map(([group_key, group]) => ({
        group_key,
        ...group,
        ...(rates.get(group_key) ?? EMPTY_RATES),
    }));
}

async function loadPartnerPricingGroupLabels(keys: string[]) {
    const groups = keys.length
        ? await prisma.channelGroup.findMany({
              where: {
                  tenant_id: PLATFORM_TENANT_ID,
                  key: { in: keys },
                  enabled: true,
                  upstream_present: true,
              },
              select: { key: true, newapi_group: true, display_name: true },
          })
        : [];
    return new Map(
        groups.map((group) => [group.key, { group_name: group.display_name, billing_group: group.newapi_group }]),
    );
}

async function describePartnerMarkupGroups(markups: GroupMarkupEdit[]): Promise<PartnerGroupPricingMarkup[]> {
    const groups = await loadPartnerPricingGroupLabels(markups.map((markup) => markup.group_key));
    return markups.flatMap((markup) => {
        const group = groups.get(markup.group_key);
        return group ? [{ ...markup, ...group }] : [];
    });
}

export async function listPartnerPurchaseMarkups(tenantId: string): Promise<PartnerGroupPricingMarkup[]> {
    return listPartnerTierPurchaseMarkups(await partnerWholesaleTier(prisma, tenantId));
}

async function listPartnerTierPurchaseMarkups(tier: PartnerWholesaleTier): Promise<PartnerGroupPricingMarkup[]> {
    const rows = await prisma.partnerWholesaleTierGroupDefault.findMany({
        where: { tier, purchase_markup_percent: { not: null } },
        select: { group_key: true, purchase_markup_percent: true },
    });
    return describePartnerMarkupGroups(
        rows.map((row) => ({ group_key: row.group_key, markup_percent: Number(row.purchase_markup_percent) })),
    );
}

export async function listPartnerWholesaleTemplate(tier: PartnerWholesaleTier) {
    const [listed, group_defaults, group_purchase_markups] = await Promise.all([
        listPartnerModelPrices(PLATFORM_TENANT_ID, 'wholesale', tier),
        listPartnerModelGroupDefaults(PLATFORM_TENANT_ID, 'wholesale', tier),
        listPartnerTierPurchaseMarkups(tier),
    ]);
    const prices = listed.map((row) => ({
        ...row,
        cells: row.cells.map((cell) => ({
            ...cell,
            route_ready: undefined,
            retail_fixed_cny: undefined,
            retail_fixed_unit: undefined,
            retail_ratio: null,
            owner_ratio: null,
            effective_retail_ratio: null,
            effective_owner_ratio: null,
        })),
    }));
    const templateDefaults = group_defaults.map((row) => ({
        ...row,
        retail_ratio: null,
        owner_ratio: null,
    }));
    const comparison = await loadPartnerAdminPriceComparison(
        { role: 'superadmin', tenant_id: null, user: null, viaBreakGlass: false },
        prices,
    ).catch((error: unknown) => {
        console.warn('[partner-pricing] 读取采购价和主站售价失败', {
            name: error instanceof Error ? error.name : typeof error,
        });
        return { group_comparisons: [], model_comparisons: [], comparison_unavailable: true };
    });
    return {
        prices,
        group_defaults: templateDefaults,
        group_purchase_markups,
        ...comparison,
        wholesale_tier: tier,
    };
}

export async function listPartnerRetailMarkups(tenantId: string): Promise<PartnerGroupPricingMarkup[]> {
    const rows = await prisma.partnerModelGroupDefault.findMany({
        where: { tenant_id: tenantId, retail_markup_percent: { not: null } },
        select: { group_key: true, retail_markup_percent: true },
    });
    return describePartnerMarkupGroups(
        rows.map((row) => ({ group_key: row.group_key, markup_percent: Number(row.retail_markup_percent) })),
    );
}

export function savePartnerModelPrices(tenantId: string, side: PriceSide, edits: ModelRateEdit[]) {
    return savePartnerModelPriceChanges(tenantId, { [side]: edits });
}

async function lockWholesaleTier(tx: Prisma.TransactionClient, tier: PartnerWholesaleTier) {
    await tx.$queryRaw(Prisma.sql`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${`partner-wholesale-tier:${tier}`}))`);
}

/** Save one shared template, protecting every partner that currently uses it. */
function fixedPriceEdit(edit: ModelRateEdit): FixedPrice | null {
    if ('price_cny_per_million_tokens' in edit)
        return { amount: edit.price_cny_per_million_tokens, unit: 'million_tokens' };
    if ('price_cny_per_second' in edit && edit.price_cny_per_second != null)
        return { amount: edit.price_cny_per_second, unit: 'second' };
    if ('price_cny_per_image' in edit && edit.price_cny_per_image != null)
        return { amount: edit.price_cny_per_image, unit: 'image' };
    if ('price_cny_per_call' in edit) return { amount: edit.price_cny_per_call, unit: 'call' };
    return null;
}

function validateFixedPrice(model: EligibleModel | undefined, condition: string, fixed: FixedPrice) {
    const conditions =
        model?.conditionCells.length && !condition ? model.conditionCells.map((cell) => cell.condition) : [condition];
    if (
        !fixedWholesaleAmountSchema.safeParse(fixed.amount).success ||
        !model ||
        model.wholesaleAmountUnit !== fixed.unit ||
        conditions.some((key) => {
            const ratio = fixedWholesaleRatio(model, key, fixed);
            return ratio == null || ratio > 100 || !ratioSchema.safeParse(ratio).success;
        })
    )
        throw new PartnerPricingError('该模型或规格的计价单位无法核验，或单价超出可设范围。');
}

export async function savePartnerWholesaleTemplate(
    tier: PartnerWholesaleTier,
    prices: WholesaleRateEdit[] = [],
    groupChanges: GroupDefaultEdit[] = [],
    markupEdits: GroupMarkupEdit[] = [],
) {
    if (!['A', 'B'].includes(tier)) throw new PartnerPricingError('代理等级无效。', 400);
    if (!prices.length && !groupChanges.length && !markupEdits.length)
        throw new PartnerPricingError('请至少修改一项价格。', 400);

    let tenantIds: string[] = [];
    try {
        await prisma.$transaction(
            async (tx) => {
                await assertPricingCatalogWritable(tx);
                await lockWholesaleTier(tx, tier);
                const partners = await tx.tenant.findMany({
                    where: { partner_owner_id: { not: null }, partner_wholesale_tier: tier },
                    select: { id: true, price_revision: true },
                    orderBy: { id: 'asc' },
                });
                tenantIds = partners.map((partner) => partner.id);
                for (const partner of partners) {
                    const guarded = await tx.tenant.updateMany({
                        where: {
                            id: partner.id,
                            price_revision: partner.price_revision,
                            partner_price_sync_pending: false,
                        },
                        data: { price_revision: { increment: 1 }, partner_price_sync_pending: true },
                    });
                    if (guarded.count !== 1)
                        throw new PartnerPricingError('该等级有代理价格正在同步，请完成同步后重试。', 409);
                    await assertPartnerPriceChangeSafe(tx, partner.id);
                }

                const eligibleRows = await loadEligibleModels(tx);
                const eligible = new Map(
                    eligibleRows.map((model) => [groupModelKey(model.groupKey, model.model), model]),
                );
                const defaultGroups = new Map<string, EligibleModel[]>();
                const eligibleGroups = new Map<string, EligibleModel[]>();
                for (const model of eligible.values()) {
                    const group = eligibleGroups.get(model.groupKey);
                    if (group) group.push(model);
                    else eligibleGroups.set(model.groupKey, [model]);
                    if (!model.supportsGroupDefault) continue;
                    const members = defaultGroups.get(model.groupKey);
                    if (members) members.push(model);
                    else defaultGroups.set(model.groupKey, [model]);
                }

                const template = await loadWholesaleTemplateRates(tx, tier);
                const previousTemplate: StoredRates = {
                    models: new Map(template.models),
                    wholesaleFixedPrices: new Map(template.wholesaleFixedPrices),
                    retailFixedPrices: new Map(),
                    legacyWholesaleRatios: new Map(),
                    groups: new Map(template.groups),
                    markups: new Map(template.markups),
                    retailMarkups: new Map(),
                };
                const editedModels = new Map<string, WholesaleRateEdit>();
                const editedGroups = new Set<string>();
                const affected = new Set<EligibleModel>();
                for (const { group_key, ratio } of groupChanges) {
                    if (editedGroups.has(group_key)) throw new PartnerPricingError('同一档次只能设置一次默认倍率。');
                    const members = defaultGroups.get(group_key);
                    if (!members && ratio != null)
                        throw new PartnerPricingError(
                            `分组「${partnerPricingGroupLabel(group_key, eligibleGroups.get(group_key))}」没有支持默认倍率的模型。`,
                        );
                    if (!members && !template.groups.has(group_key)) continue;
                    const defaults = template.groups.get(group_key) ?? EMPTY_RATES;
                    template.groups.set(group_key, { ...defaults, wholesale_ratio: ratio });
                    editedGroups.add(group_key);
                    for (const member of members ?? []) affected.add(member);
                }

                for (const edit of prices) {
                    const key = rateKey(edit.group_key, edit.model, edit.condition);
                    if (editedModels.has(key)) throw new PartnerPricingError('同一模型的计费条件只能出现一次。');
                    editedModels.set(key, edit);
                    const model = eligible.get(groupModelKey(edit.group_key, edit.model));
                    const ratio = 'ratio' in edit ? edit.ratio : null;
                    const fixed = fixedPriceEdit(edit);
                    if (fixed) {
                        validateFixedPrice(model, edit.condition, fixed);
                        template.wholesaleFixedPrices.set(key, fixed);
                    } else {
                        template.wholesaleFixedPrices.delete(key);
                    }
                    if (
                        (!model ||
                            (edit.condition &&
                                !model.conditionCells.some((cell) => cell.condition === edit.condition))) &&
                        ratio != null
                    )
                        throw new PartnerPricingError('该模型或计费条件未开放，或计价基准无法核验。');
                    if (model && !model.wholesaleAmountUnit && ratio != null)
                        throw new PartnerPricingError('该模型的拿货价请按分组设置。');
                    if (model) affected.add(model);
                    const previous = template.models.get(key) ?? EMPTY_RATES;
                    template.models.set(key, { ...previous, wholesale_ratio: ratio });
                }

                const markupSnapshots = new Map<string, { percent: number | null; ratios: MarkupSnapshot }>();
                if (markupEdits.length) {
                    const pricedGroups = new Set(
                        markupEdits.filter((edit) => edit.markup_percent != null).map((edit) => edit.group_key),
                    );
                    const source = pricedGroups.size
                        ? await loadPurchaseMarkupSource(eligibleRows, pricedGroups)
                        : null;
                    for (const { group_key, markup_percent } of markupEdits) {
                        if (markupSnapshots.has(group_key))
                            throw new PartnerPricingError('同一档次只能设置一次采购加价。');
                        const ratios = markup_percent == null ? [] : markupSnapshot(source!, group_key, markup_percent);
                        if (markup_percent != null && !ratios.length)
                            throw new PartnerPricingError(
                                `分组「${partnerPricingGroupLabel(group_key, eligibleGroups.get(group_key))}」没有可核验采购价的模型，暂时无法设置采购加价。`,
                            );
                        markupSnapshots.set(group_key, { percent: markup_percent, ratios });
                        if (markup_percent == null) template.markups.delete(group_key);
                        else
                            template.markups.set(group_key, {
                                percent: markup_percent,
                                ratios: new Map(
                                    ratios.map(({ model, condition, ratio }) => [
                                        rateKey(group_key, model, condition),
                                        ratio,
                                    ]),
                                ),
                            });
                        editedGroups.add(group_key);
                        for (const model of eligibleGroups.get(group_key) ?? []) affected.add(model);
                    }
                }

                if (affected.size && tenantIds.length) {
                    for (const tenantId of tenantIds) {
                        const partnerRates = await loadRates(tx, tenantId);
                        const previousRates = mergeWholesaleTemplateRates(previousTemplate, partnerRates);
                        const nextRates = mergeWholesaleTemplateRates(template, partnerRates);
                        for (const model of affected) {
                            for (const cell of listCells(model, nextRates)) {
                                if (model.conditionCells.length && !cell.condition) continue;
                                const previous = cellRates(model, cell.condition, previousRates);
                                if (
                                    cell.effective_wholesale_ratio != null &&
                                    cell.effective_retail_ratio != null &&
                                    cell.effective_retail_ratio < cell.effective_wholesale_ratio &&
                                    (cell.effective_wholesale_ratio !== previous.effective_wholesale_ratio ||
                                        cell.effective_retail_ratio !== previous.effective_retail_ratio)
                                )
                                    throw new PartnerPricingError(
                                        `${model.displayName} ${cell.label} 的代理客户售价低于批发价，无法更新该等级模板。`,
                                        409,
                                    );
                            }
                        }
                    }
                }

                for (const groupKey of editedGroups) {
                    const rates = template.groups.get(groupKey) ?? EMPTY_RATES;
                    const markup = markupSnapshots.get(groupKey);
                    if (!template.markups.has(groupKey) && rates.wholesale_ratio == null) {
                        await tx.partnerWholesaleTierGroupDefault.deleteMany({ where: { tier, group_key: groupKey } });
                        continue;
                    }
                    await tx.partnerWholesaleTierGroupDefault.upsert({
                        where: { tier_group_key: { tier, group_key: groupKey } },
                        create: {
                            tier,
                            group_key: groupKey,
                            wholesale_ratio: rates.wholesale_ratio,
                            ...(markup?.percent != null && {
                                purchase_markup_percent: markup.percent,
                                purchase_markup_ratios: markup.ratios,
                            }),
                        },
                        update: {
                            wholesale_ratio: rates.wholesale_ratio,
                            ...(markup && {
                                purchase_markup_percent: markup.percent,
                                purchase_markup_ratios: markup.percent == null ? Prisma.DbNull : markup.ratios,
                            }),
                        },
                    });
                }
                for (const [key, edit] of editedModels) {
                    const identity = { tier, group_key: edit.group_key, model: edit.model, condition: edit.condition };
                    const wholesale = template.models.get(key)?.wholesale_ratio ?? null;
                    const fixed = template.wholesaleFixedPrices.get(key);
                    if (wholesale == null && !fixed) {
                        await tx.partnerWholesaleTierModelPrice.deleteMany({ where: identity });
                    } else {
                        await tx.partnerWholesaleTierModelPrice.upsert({
                            where: {
                                tier_group_key_model_condition: {
                                    tier,
                                    group_key: edit.group_key,
                                    model: edit.model,
                                    condition: edit.condition,
                                },
                            },
                            create: {
                                ...identity,
                                wholesale_ratio: wholesale,
                                ...(fixed && { wholesale_fixed_cny: fixed.amount, wholesale_fixed_unit: fixed.unit }),
                            },
                            update: {
                                wholesale_ratio: wholesale,
                                ...(fixed || previousTemplate.wholesaleFixedPrices.has(key)
                                    ? {
                                          wholesale_fixed_cny: fixed?.amount ?? null,
                                          wholesale_fixed_unit: fixed?.unit ?? null,
                                      }
                                    : {}),
                            },
                        });
                    }
                }
            },
            { timeout: 30000 },
        );
    } catch (error) {
        if (error instanceof PricingPublishError) throw new PartnerPricingError(error.message, error.status);
        throw error;
    }

    const { resyncPartnerPricing } = await import('./pricing-sync');
    const failed: string[] = [];
    for (const tenantId of tenantIds) {
        try {
            await resyncPartnerPricing(tenantId);
        } catch (error) {
            failed.push(tenantId);
            console.warn('[partner-model-pricing] tier template saved, synchronization pending', {
                tenantId,
                tier,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }
    if (failed.length)
        throw new PartnerPricingSyncPendingError(
            `等级 ${tier} 模板已保存，${failed.length} 个代理的新-api 同步待重试。`,
        );
}

export async function updatePartnerWholesaleTier(tenantId: string, tier: PartnerWholesaleTier) {
    if (!isPartnerTenant(tenantId)) throw new PartnerPricingError('平台主体不能设置代理等级。', 400);
    if (!['A', 'B'].includes(tier)) throw new PartnerPricingError('代理等级无效。', 400);

    let changed = false;
    try {
        await prisma.$transaction(
            async (tx) => {
                await assertPricingCatalogWritable(tx);
                const current = await tx.tenant.findUnique({
                    where: { id: tenantId },
                    select: {
                        id: true,
                        partner_owner_id: true,
                        partner_wholesale_tier: true,
                        price_revision: true,
                        partner_price_sync_pending: true,
                    },
                });
                if (!current?.partner_owner_id) throw new PartnerPricingError('代理租户不存在。', 404);
                if (current.partner_wholesale_tier === tier) return;
                for (const lockTier of [current.partner_wholesale_tier, tier].sort())
                    await lockWholesaleTier(tx, lockTier);

                const guarded = await tx.tenant.updateMany({
                    where: {
                        id: tenantId,
                        partner_wholesale_tier: current.partner_wholesale_tier,
                        price_revision: current.price_revision,
                        partner_price_sync_pending: false,
                    },
                    data: { price_revision: { increment: 1 }, partner_price_sync_pending: true },
                });
                if (guarded.count !== 1) throw new PartnerPricingError('该代理的价格正在同步，请完成同步后重试。', 409);
                await assertPartnerPriceChangeSafe(tx, tenantId);

                const [eligible, previousRates, template] = await Promise.all([
                    loadEligibleModels(tx),
                    loadRates(tx, tenantId),
                    loadWholesaleTemplateRates(tx, tier),
                ]);
                const nextRates = mergeWholesaleTemplateRates(template, previousRates);
                for (const model of eligible) {
                    for (const cell of listCells(model, nextRates)) {
                        if (model.conditionCells.length && !cell.condition) continue;
                        const previous = cellRates(model, cell.condition, previousRates);
                        const next = cellRates(model, cell.condition, nextRates);
                        if (previous.effective_retail_ratio != null && next.effective_wholesale_ratio == null)
                            throw new PartnerPricingError(
                                `等级 ${tier} 尚未配置 ${model.displayName} ${cell.label} 的拿货价。`,
                                409,
                            );
                        if (
                            next.effective_retail_ratio != null &&
                            next.effective_wholesale_ratio != null &&
                            next.effective_retail_ratio < next.effective_wholesale_ratio
                        )
                            throw new PartnerPricingError(
                                `该代理 ${model.displayName} ${cell.label} 的零售价低于等级 ${tier} 拿货价。`,
                                409,
                            );
                    }
                }
                await tx.tenant.update({
                    where: { id: tenantId },
                    data: { partner_wholesale_tier: tier },
                });
                changed = true;
            },
            { timeout: 30000 },
        );
    } catch (error) {
        if (error instanceof PricingPublishError) throw new PartnerPricingError(error.message, error.status);
        throw error;
    }
    if (!changed) return;
    const { resyncPartnerPricing } = await import('./pricing-sync');
    try {
        await resyncPartnerPricing(tenantId);
    } catch (error) {
        console.warn('[partner-model-pricing] tier assignment saved, synchronization pending', {
            tenantId,
            tier,
            error: error instanceof Error ? error.message : String(error),
        });
        throw new PartnerPricingSyncPendingError('代理等级已更新，new-api 同步待重试。');
    }
}

export async function savePartnerModelPriceChanges(
    tenantId: string,
    changes: ModelPriceChanges,
    groupChanges: GroupDefaultChanges = {},
    markupEdits: GroupMarkupEdit[] = [],
    retailMarkupEdits: GroupMarkupEdit[] = [],
) {
    if (!isPartnerTenant(tenantId)) throw new PartnerPricingError('平台主体无需设置代理模型价格。');
    const wholesaleEdits = changes.wholesale ?? [];
    const wholesaleGroupEdits = groupChanges.wholesale ?? [];
    if (wholesaleEdits.length || wholesaleGroupEdits.length || markupEdits.length) {
        await savePartnerWholesaleTemplate(
            await partnerWholesaleTier(prisma, tenantId),
            wholesaleEdits,
            wholesaleGroupEdits,
            markupEdits,
        );
        changes = { ...changes, wholesale: undefined };
        groupChanges = { ...groupChanges, wholesale: undefined };
        markupEdits = [];
    }
    if (
        !Object.values(changes).some((edits) => edits?.length) &&
        !Object.values(groupChanges).some((edits) => edits?.length) &&
        !retailMarkupEdits.length
    )
        return;
    const sides = ['wholesale', 'retail', 'owner'] as const;
    try {
        await prisma.$transaction(
            async (tx) => {
                await assertPricingCatalogWritable(tx);
                // Updates lock the same tenant row as upstream request reservation.
                await tx.tenant.update({
                    where: { id: tenantId },
                    data: { price_revision: { increment: 1 }, partner_price_sync_pending: true },
                });
                await assertPartnerPriceChangeSafe(tx, tenantId);
                const stored = await loadRates(tx, tenantId);
                const eligible = new Map(
                    (await loadEligibleModels(tx)).map((model) => [groupModelKey(model.groupKey, model.model), model]),
                );
                const defaultGroups = new Map<string, EligibleModel[]>();
                const eligibleGroups = new Map<string, EligibleModel[]>();
                for (const model of eligible.values()) {
                    const group = eligibleGroups.get(model.groupKey);
                    if (group) group.push(model);
                    else eligibleGroups.set(model.groupKey, [model]);
                    if (!model.supportsGroupDefault) continue;
                    const members = defaultGroups.get(model.groupKey);
                    if (members) members.push(model);
                    else defaultGroups.set(model.groupKey, [model]);
                }
                const edited = new Map<string, ModelRateEdit>();
                const editedGroups = new Set<string>();
                const affected = new Set<EligibleModel>();
                const previousRates: StoredRates = {
                    models: new Map(stored.models),
                    wholesaleFixedPrices: stored.wholesaleFixedPrices,
                    retailFixedPrices: new Map(stored.retailFixedPrices),
                    legacyWholesaleRatios: stored.legacyWholesaleRatios,
                    groups: new Map(stored.groups),
                    markups: new Map(stored.markups),
                    retailMarkups: new Map(stored.retailMarkups),
                };
                for (const side of sides) {
                    const seenGroups = new Set<string>();
                    for (const { group_key, ratio } of groupChanges[side] ?? []) {
                        if (seenGroups.has(group_key)) throw new PartnerPricingError('同一档次只能设置一次默认倍率。');
                        seenGroups.add(group_key);
                        const members = defaultGroups.get(group_key);
                        if (!members && ratio != null)
                            throw new PartnerPricingError(
                                `分组「${partnerPricingGroupLabel(group_key, eligibleGroups.get(group_key))}」没有支持默认倍率的模型。`,
                            );
                        if (!members && !stored.groups.has(group_key)) continue;
                        const defaults = stored.groups.get(group_key) ?? EMPTY_RATES;
                        stored.groups.set(group_key, { ...defaults, [`${side}_ratio`]: ratio });
                        editedGroups.add(group_key);
                        for (const member of members ?? []) affected.add(member);
                    }

                    const seen = new Set<string>();
                    for (const edit of changes[side] ?? []) {
                        const key = rateKey(edit.group_key, edit.model, edit.condition);
                        if (seen.has(key)) throw new PartnerPricingError('同一模型的计费条件只能出现一次。');
                        seen.add(key);
                        edited.set(key, edit);
                        const model = eligible.get(groupModelKey(edit.group_key, edit.model));
                        const fixed = fixedPriceEdit(edit);
                        let ratio = 'ratio' in edit ? edit.ratio : null;
                        if (side === 'retail') {
                            if (fixed) {
                                validateFixedPrice(model, edit.condition, fixed);
                                stored.retailFixedPrices.set(key, fixed);
                            } else {
                                stored.retailFixedPrices.delete(key);
                            }
                            if (model && !model.wholesaleAmountUnit && ratio != null)
                                throw new PartnerPricingError('该模型的零售价请按分组设置。');
                        } else if (fixed) {
                            // Self-use price editing retains its existing ratio storage contract.
                            if (fixed.unit === 'million_tokens' || fixed.unit === 'call')
                                throw new PartnerPricingError('该自用价格计量单位无法核验。');
                            validateFixedPrice(model, edit.condition, fixed);
                            const parsed = ratioSchema.safeParse(
                                model ? fixedWholesaleRatio(model, edit.condition, fixed) : null,
                            );
                            if (!parsed.success) throw new PartnerPricingError('该自用价格超出可设范围。');
                            ratio = parsed.data;
                        }
                        if (
                            (!model ||
                                (edit.condition &&
                                    !model.conditionCells.some((cell) => cell.condition === edit.condition))) &&
                            ratio != null
                        )
                            throw new PartnerPricingError('该模型或计费条件未开放，或计费基准无法核验。');
                        if (model) affected.add(model);
                        const row = stored.models.get(key) ?? EMPTY_RATES;
                        stored.models.set(key, { ...row, [`${side}_ratio`]: ratio });
                    }
                }

                const markupSnapshots = new Map<string, { percent: number | null; ratios: MarkupSnapshot }>();
                if (markupEdits.length) {
                    const pricedGroups = new Set(
                        markupEdits.filter((edit) => edit.markup_percent != null).map((edit) => edit.group_key),
                    );
                    const source = pricedGroups.size
                        ? await loadPurchaseMarkupSource([...eligible.values()], pricedGroups)
                        : null;
                    for (const { group_key, markup_percent } of markupEdits) {
                        if (markupSnapshots.has(group_key))
                            throw new PartnerPricingError('同一档次只能设置一次采购加价。');
                        const ratios = markup_percent == null ? [] : markupSnapshot(source!, group_key, markup_percent);
                        if (markup_percent != null && !ratios.length)
                            throw new PartnerPricingError(
                                `分组「${partnerPricingGroupLabel(group_key, eligibleGroups.get(group_key))}」没有可核验采购价的模型，暂时无法设置采购加价。`,
                            );
                        markupSnapshots.set(group_key, { percent: markup_percent, ratios });
                        if (markup_percent == null) stored.markups.delete(group_key);
                        else
                            stored.markups.set(group_key, {
                                percent: markup_percent,
                                ratios: new Map(
                                    ratios.map(({ model, condition, ratio }) => [
                                        rateKey(group_key, model, condition),
                                        ratio,
                                    ]),
                                ),
                            });
                        editedGroups.add(group_key);
                        for (const model of eligibleGroups.get(group_key) ?? []) affected.add(model);
                    }
                }
                const editedRetailMarkups = new Map<string, number | null>();
                for (const { group_key, markup_percent } of retailMarkupEdits) {
                    if (editedRetailMarkups.has(group_key))
                        throw new PartnerPricingError('同一档次只能设置一次零售加价。');
                    const members = eligibleGroups.get(group_key) ?? [];
                    if (markup_percent != null) {
                        const hasWholesale = members.some((model) =>
                            listCells(model, stored).some(
                                (cell) =>
                                    (model.conditionCells.length === 0 || cell.condition !== '') &&
                                    cell.effective_wholesale_ratio != null,
                            ),
                        );
                        if (!hasWholesale)
                            throw new PartnerPricingError(
                                `分组「${partnerPricingGroupLabel(group_key, members)}」还没有可用的批发价。`,
                            );
                        stored.retailMarkups.set(group_key, markup_percent);
                    } else {
                        stored.retailMarkups.delete(group_key);
                    }
                    editedRetailMarkups.set(group_key, markup_percent);
                    editedGroups.add(group_key);
                    for (const model of members) affected.add(model);
                }
                for (const groupKey of editedGroups) {
                    const { wholesale_ratio: wholesale, retail_ratio: retail } =
                        stored.groups.get(groupKey) ?? EMPTY_RATES;
                    if (wholesale != null && retail != null && retail < wholesale)
                        throw new PartnerPricingError('档次默认零售倍率不能低于默认批发倍率。', 409);
                    const editedRetail = groupChanges.retail?.find((edit) => edit.group_key === groupKey);
                    if (
                        editedRetail?.ratio != null &&
                        !defaultGroups
                            .get(groupKey)
                            ?.some((model) =>
                                listCells(model, stored).some(
                                    (cell) =>
                                        (!model.conditionCells.length || cell.condition !== '') &&
                                        cell.effective_wholesale_ratio != null,
                                ),
                            )
                    )
                        throw new PartnerPricingError(
                            `分组「${partnerPricingGroupLabel(groupKey, defaultGroups.get(groupKey))}」还没有开放模型的批发价。`,
                        );
                }
                for (const model of affected) {
                    const cells = listCells(model, stored);
                    for (const cell of cells) {
                        if (model.conditionCells.length && !cell.condition) continue;
                        const { effective_retail_ratio: retail, effective_wholesale_ratio: wholesale } = cell;
                        if (editedRetailMarkups.get(model.groupKey) != null && wholesale != null && retail == null)
                            throw new PartnerPricingError(
                                `${model.displayName} ${cell.label} 的加价结果超出可设范围。`,
                            );
                        if (wholesale == null && changes.retail !== undefined && retail != null)
                            throw new PartnerPricingError(`${model.displayName} ${cell.label} 没有开放批发价。`);
                        const previous = cellRates(model, cell.condition, previousRates);
                        if (
                            wholesale != null &&
                            retail != null &&
                            retail < wholesale &&
                            (retail !== previous.effective_retail_ratio ||
                                wholesale !== previous.effective_wholesale_ratio)
                        )
                            throw new PartnerPricingError(
                                `${model.displayName} ${cell.label} 的代理客户售价低于批发价。`,
                                409,
                            );
                    }
                }
                for (const groupKey of editedGroups) {
                    const identity = { tenant_id: tenantId, group_key: groupKey };
                    const newRates = stored.groups.get(groupKey) ?? EMPTY_RATES;
                    const markup = markupSnapshots.get(groupKey);
                    if (
                        !stored.markups.has(groupKey) &&
                        !stored.retailMarkups.has(groupKey) &&
                        Object.values(newRates).every((rate) => rate == null)
                    ) {
                        await tx.partnerModelGroupDefault.deleteMany({ where: identity });
                    } else {
                        const values = {
                            ...newRates,
                            ...(markup && {
                                purchase_markup_percent: markup.percent,
                                purchase_markup_ratios: markup.percent == null ? Prisma.DbNull : markup.ratios,
                            }),
                            ...(editedRetailMarkups.has(groupKey) && {
                                retail_markup_percent: editedRetailMarkups.get(groupKey) ?? null,
                            }),
                        };
                        await tx.partnerModelGroupDefault.upsert({
                            where: { tenant_id_group_key: identity },
                            create: { ...identity, ...values },
                            update: values,
                        });
                    }
                }
                for (const [key, edit] of edited) {
                    const identity = {
                        tenant_id: tenantId,
                        group_key: edit.group_key,
                        model: edit.model,
                        condition: edit.condition,
                    };
                    const newRates = stored.models.get(key)!;
                    const fixed = stored.retailFixedPrices.get(key);
                    const priorFixed = previousRates.retailFixedPrices.get(key);
                    const legacyWholesale = stored.legacyWholesaleRatios.get(key) ?? null;
                    const tenantRates = { ...newRates, wholesale_ratio: legacyWholesale };
                    if (!fixed && Object.values(tenantRates).every((rate) => rate == null)) {
                        await tx.partnerModelPrice.deleteMany({ where: identity });
                    } else {
                        const fixedValues = fixed
                            ? { retail_fixed_cny: fixed.amount, retail_fixed_unit: fixed.unit }
                            : priorFixed
                              ? { retail_fixed_cny: null, retail_fixed_unit: null }
                              : {};
                        const update = {
                            retail_ratio: newRates.retail_ratio,
                            owner_ratio: newRates.owner_ratio,
                            ...(!stored.wholesaleFixedPrices.has(key) && { wholesale_ratio: legacyWholesale }),
                            ...fixedValues,
                        };
                        await tx.partnerModelPrice.upsert({
                            where: { tenant_id_group_key_model_condition: identity },
                            create: { ...identity, ...tenantRates, ...fixedValues },
                            update,
                        });
                    }
                }
            },
            { timeout: 30000 },
        );
    } catch (error) {
        if (error instanceof PricingPublishError) throw new PartnerPricingError(error.message, error.status);
        throw error;
    }
    const { resyncPartnerPricing } = await import('./pricing-sync');
    try {
        await resyncPartnerPricing(tenantId);
    } catch (error) {
        console.warn('[partner-model-pricing] saved price awaiting new-api group reconciliation', { tenantId, error });
        throw new PartnerPricingError('模型价格已保存，新渠道权限同步尚未确认，请稍后重试。', 503);
    }
}

/** Stage changed purchase-based quotes for the regular new-api reconciliation. */
export async function refreshPartnerPurchaseMarkups(options?: {
    groupKeys: readonly string[];
    gatedRevisions: ReadonlyMap<string, number>;
}): Promise<Set<PartnerWholesaleTier>> {
    return withPlatformMediaPublication(
        () => refreshPartnerPurchaseMarkupsLocked(options),
        () => new PartnerPricingError('媒体定价正在发布，请稍后刷新代理采购加价。', 409),
    );
}

async function refreshPartnerPurchaseMarkupsLocked(options?: {
    groupKeys: readonly string[];
    gatedRevisions: ReadonlyMap<string, number>;
}) {
    const rules = await prisma.partnerWholesaleTierGroupDefault.findMany({
        where: {
            purchase_markup_percent: { not: null },
            ...(options && { group_key: { in: [...options.groupKeys] } }),
        },
    });
    const failedTiers = new Set<PartnerWholesaleTier>();
    if (!rules.length) return failedTiers;
    const source = await loadPurchaseMarkupSource(
        await loadEligibleModels(prisma),
        new Set(rules.map((rule) => rule.group_key)),
    );
    const changed = new Map<
        PartnerWholesaleTier,
        Map<string, { ratios: MarkupSnapshot; updatedAt: Date; percent: Prisma.Decimal | null }>
    >();
    for (const rule of rules) {
        const ratios = markupSnapshot(source, rule.group_key, Number(rule.purchase_markup_percent));
        const previous = markupSnapshotSchema.safeParse(rule.purchase_markup_ratios);
        if (previous.success && JSON.stringify(previous.data) === JSON.stringify(ratios)) continue;
        const groups = changed.get(rule.tier) ?? new Map();
        groups.set(rule.group_key, {
            ratios,
            updatedAt: rule.updated_at,
            percent: rule.purchase_markup_percent,
        });
        changed.set(rule.tier, groups);
    }

    for (const [tier, groups] of changed) {
        try {
            await prisma.$transaction(
                async (tx) => {
                    await assertPricingCatalogWritable(tx);
                    await lockWholesaleTier(tx, tier);
                    const partners = await tx.tenant.findMany({
                        where: { partner_owner_id: { not: null }, partner_wholesale_tier: tier },
                        select: { id: true, price_revision: true, partner_price_sync_pending: true },
                        orderBy: { id: 'asc' },
                    });
                    for (const partner of partners) {
                        const expectedRevision = options?.gatedRevisions.get(partner.id);
                        // Ordinary reconciliation may recover a durable pending gate left by an interrupted
                        // platform publication; the global pricing writer lock excludes a live publication.
                        const alreadyPending = options ? true : partner.partner_price_sync_pending === true;
                        if (
                            options &&
                            (expectedRevision == null ||
                                expectedRevision !== partner.price_revision ||
                                partner.partner_price_sync_pending !== true)
                        )
                            throw new PartnerPricingError('代理定价保护状态已变化，无法刷新采购加价。', 409);
                        const matched = await tx.tenant.updateMany({
                            where: {
                                id: partner.id,
                                price_revision: partner.price_revision,
                                partner_price_sync_pending: alreadyPending,
                            },
                            data: {
                                partner_price_sync_pending: true,
                                ...(!options && { price_revision: { increment: 1 } }),
                            },
                        });
                        if (matched.count !== 1)
                            throw new PartnerPricingError('该等级有代理价格正在同步，采购加价刷新已延后。', 409);
                        await assertPartnerPriceChangeSafe(tx, partner.id);
                    }
                    for (const [groupKey, { ratios, updatedAt, percent }] of groups) {
                        const matched = await tx.partnerWholesaleTierGroupDefault.updateMany({
                            where: {
                                tier,
                                group_key: groupKey,
                                updated_at: updatedAt,
                                purchase_markup_percent: percent,
                            },
                            data: { purchase_markup_ratios: ratios },
                        });
                        if (matched.count !== 1) throw new PartnerPricingError('采购加价规则已变更，刷新已延后。', 409);
                    }
                },
                { timeout: 30000 },
            );
        } catch (error) {
            if (options) throw error;
            failedTiers.add(tier);
            console.warn('[partner-model-pricing] purchase markup refresh deferred', {
                tier,
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }
    return failedTiers;
}

export interface PartnerConditionRate {
    wholesaleRatio: number;
    retailRatio: number;
    nativeRetailGroupRatio: number;
    officialRateCny: number;
}

export interface PartnerModelPriceQuote {
    groupKey: string;
    billingGroup: string;
    model: string;
    condition: string;
    basis: PartnerModelPricingRow['basis'];
    /** 直接按公开计费分组结算，不依赖预置的 pp- 私有分组。 */
    shared: boolean;
    /** Uses the native model/condition pricing policy on the original billing group. */
    policy?: true;
    conditionRates?: Record<string, PartnerConditionRate>;
    wholesaleRatio: number;
    retailRatio: number;
    nativeRetailGroupRatio: number;
    nativeWholesaleGroupRatio: number;
    publicGroupRatio: number;
    channelIds: number[];
    officialRateCny: number | null;
    nativeBaseRateCny: number | null;
    basePrices: PartnerModelPricingRow['base_prices'];
}

export async function resolvePartnerModelPrice(args: {
    tenantId: string;
    model: string;
    groupKey: string;
    resolution?: string;
    hasVideo?: boolean;
    forOwner?: boolean;
}): Promise<PartnerModelPriceQuote | null> {
    const filter = { groupKey: args.groupKey, model: args.model };
    const policy = await llmroutePricingEnabled();
    const [models, stored] = await Promise.all([
        loadEligibleModels(prisma, filter, policy),
        loadRates(prisma, args.tenantId, filter),
    ]);
    const model = models[0];
    if (!model) return null;
    if (
        !policy &&
        model.base.mode === 'video_second' &&
        (!model.base.privatePriceReady ||
            !loadProvisionedPartnerRoutes().has(partnerRouteKey(model.groupKey, model.model, '')))
    )
        return null;
    const { base } = model;
    const image = base.mode === 'image_resolution';
    const resolveSize = image && base.groupOverride ? groupImageResolution : normalizeImageResolution;
    const condition = image
        ? (resolveSize(args.resolution)?.toLowerCase() ?? '')
        : model.conditionCells.length
          ? `${args.resolution}·${args.hasVideo ? 'video' : 'none'}`
          : '';
    const selected = model.conditionCells.find((cell) => cell.condition === condition);
    if (model.conditionCells.length && (!selected || (!image && args.hasVideo === undefined))) return null;
    const cell = cellRates(model, condition, stored);
    const rates = effectiveCallRates(cell, args.forOwner ?? false);
    if (!rates) return null;
    const shared = !policy && !condition && sharedCandidate(model, loadProvisionedPartnerRoutes());
    // Snapshots use the amount charged to the operating balance, including owner calls.
    // 公共分组计费时自用身份在 new-api 恒为 1（只是余额闸门）：除数写 1，账本仍按真实自用倍率记账。
    const { cost } = rates;
    const wholesaleRatio = cost;
    const retailRatio = shared && args.forOwner ? PARTNER_OWNER_SHARED_GROUP_RATIO : rates.charge;
    const factor = nativePriceFactor(model, condition, policy);
    const nativeRetailGroupRatio =
        shared && args.forOwner ? PARTNER_OWNER_SHARED_GROUP_RATIO : nativeRatio(retailRatio * factor);
    const nativeWholesaleGroupRatio = nativeRatio(wholesaleRatio * factor);
    if (!positive(nativeRetailGroupRatio) || !positive(nativeWholesaleGroupRatio)) return null;
    const conditionRates =
        policy && model.conditionCells.length
            ? (Object.fromEntries(
                  model.conditionCells.flatMap((cell) => {
                      const rates = effectiveCallRates(
                          cellRates(model, cell.condition, stored),
                          args.forOwner ?? false,
                      );
                      // A delivery may settle at a different supported output resolution. Freeze all prices that
                      // can settle this request, including its native coefficient, before accepting it.
                      if (!rates || !positive(rates.charge) || !positive(rates.cost)) return [];
                      return [
                          [
                              cell.condition,
                              {
                                  wholesaleRatio: rates.cost,
                                  retailRatio: rates.charge,
                                  officialRateCny: cell.official,
                                  nativeRetailGroupRatio: nativeRatio(
                                      nativePriceFactor(model, cell.condition, policy) * rates.charge,
                                  ),
                              },
                          ],
                      ];
                  }),
              ) as Record<string, PartnerConditionRate>)
            : undefined;
    if (conditionRates && !Object.hasOwn(conditionRates, condition)) return null;
    return {
        groupKey: args.groupKey,
        billingGroup: model.billingGroup,
        model: model.model,
        condition,
        basis: modelBasis(model),
        shared,
        ...(policy && { policy: true }),
        ...(conditionRates && { conditionRates }),
        wholesaleRatio,
        retailRatio,
        nativeRetailGroupRatio,
        nativeWholesaleGroupRatio,
        publicGroupRatio: model.publicRatio,
        channelIds: model.channelIds,
        officialRateCny: selected?.official ?? null,
        nativeBaseRateCny: model.base.mode === 'video_second' ? model.base.rateCny : (selected?.native ?? null),
        basePrices: selected ? [] : model.basePrices,
    };
}
