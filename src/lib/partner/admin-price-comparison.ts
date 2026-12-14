import 'server-only';
import type { AdminPrincipal } from '@/lib/admin/auth';
import { calculateCostPricing, pricingCostConfigSchema } from '@/lib/admin/pricing-cost';
import { costMapping } from '@/lib/admin/pricing-cost-store';
import { BASE_FX, groupRatioOf, readBasePrice } from '@/lib/admin/pricing-simple-core';
import { loadSdSpecialPrices } from '@/lib/admin/sd-special-pricing';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { flattenBase } from '@/lib/customer-pricing/math';
import { prisma } from '@/lib/db';
import { scalePricingAmount } from '@/lib/models/tiered-pricing-details';
import { getPricingPublishOptions } from '@/lib/newapi/client';
import { advancedSyncPrice, AIGAS_AUDIO_MODEL, AIGAS_AUDIO_PLUGIN_KEY } from '@/lib/newapi/catalog-sync-advanced';
import { syncPricesFromOptions } from '@/lib/newapi/catalog-sync-prices';
import { isActiveSdSpecialSku, SD_SPECIAL_GROUP } from '@/lib/sd-special-video';
import type { PartnerModelPricingRow } from './model-pricing-types';

export type PartnerAdminPriceAmount = PartnerModelPricingRow['base_prices'][number];

export interface PartnerAdminGroupComparison {
    group_key: string;
    group_name: string;
    billing_group: string;
    purchase_ratio: number | null;
    platform_ratio: number | null;
    purchase_second_range?: [min: number, max: number];
    platform_second_range?: [min: number, max: number];
    purchase_image_range?: [min: number, max: number];
    platform_image_range?: [min: number, max: number];
}

export interface PartnerAdminModelComparison {
    group_key: string;
    model: string;
    cells: Array<{
        condition: string;
        purchase_prices: PartnerAdminPriceAmount[];
        purchase_markup_eligible?: boolean;
        platform_prices: PartnerAdminPriceAmount[];
    }>;
}

type CostRule = Awaited<ReturnType<typeof readCostRules>>[number];
type Groups = Awaited<ReturnType<typeof readGroups>>;
type SdPrices = Awaited<ReturnType<typeof loadSdSpecialPrices>>;
const modelKey = (group: string, model: string) => JSON.stringify([group, model]);
const wanSecondSku = /^wan3\.0-(?:480p|720p|1080p)(?:-prime)?-官方版$/;

function readGroups() {
    return prisma.channelGroup.findMany({
        where: { tenant_id: PLATFORM_TENANT_ID, enabled: true, upstream_present: true },
        orderBy: { tier_level: 'asc' },
    });
}

function readCostRules(rows: readonly PartnerModelPricingRow[]) {
    return prisma.pricingCostRule.findMany({
        where: {
            tier: { in: [...new Set(rows.map((row) => row.group_key))] },
            model: {
                tenant_id: PLATFORM_TENANT_ID,
                enabled: true,
                archived: false,
                slug: { in: [...new Set(rows.map((row) => row.model))] },
            },
        },
        include: { model: true },
    });
}

function recordedCost(rule: CostRule | undefined, groups: Groups) {
    if (!rule) return null;
    try {
        const current = costMapping(rule.model, rule.tier, groups);
        if (current.channel_id !== rule.channel_id || current.upstream_model !== rule.upstream_model) return null;
        const config = pricingCostConfigSchema.safeParse(rule.config);
        return config.success ? { config: config.data, lines: calculateCostPricing(config.data).lines } : null;
    } catch {
        return null;
    }
}

type RecordedCost = ReturnType<typeof recordedCost>;

function purchaseAmounts(
    row: PartnerModelPricingRow,
    condition: string,
    recorded: RecordedCost,
    groupRate: number | null,
): PartnerAdminPriceAmount[] {
    if (row.basis === 'image_resolution') {
        const cell = row.cells.find((c) => c.condition === condition);
        if (!condition || cell?.base_cny == null) return [];
        if (!recorded || recorded.config.basis !== 'image') return [];
        const variants = recorded.config.variants.filter((variant) => variant.resolution.toLowerCase() === condition);
        const amount = variants.length === 1 ? recorded.lines.find((line) => line.key === variants[0].key)?.cost : null;
        return amount == null ? [] : [{ key: condition, label: '', unit: 'image', amount }];
    }
    if (row.basis === 'official_video_token') {
        if (!recorded || recorded.config.basis !== 'video' || recorded.config.video_unit !== 'million_tokens')
            return [];
        if (!condition) return [];
        const [resolution, input] = condition.split('·');
        const variant = recorded.config.variants.find(
            (cell) =>
                cell.resolution.toLowerCase() === resolution &&
                cell.reference_video === (input === 'video' ? 'with' : 'without'),
        );
        const amount = recorded.lines.find((line) => line.key === variant?.key)?.cost;
        return amount == null ? [] : [{ key: condition, label: '', unit: 'million_tokens', amount }];
    }
    if (!recorded) return groupRate === null ? [] : priceWithGroupRate(row.base_prices, groupRate);
    const unit = row.base_prices[0]?.unit;
    return recorded.lines.flatMap(({ key, label, unit: purchaseUnit, cost }) =>
        cost !== null && (purchaseUnit === 'image' ? unit === 'call' : unit === purchaseUnit) && unit
            ? [{ key, label, unit, amount: cost }]
            : [],
    );
}

function priceWithGroupRate(base: PartnerAdminPriceAmount[], ratio: number): PartnerAdminPriceAmount[] {
    try {
        return base.map((cell) => ({ ...cell, amount: scalePricingAmount(cell.amount, ratio) }));
    } catch {
        return [];
    }
}

function readPlatformRatio(group: string, options: Record<string, unknown>): number | null {
    try {
        return groupRatioOf(options, group);
    } catch {
        return null;
    }
}

function readPurchaseRatio(group: Groups[number] | undefined): number | null {
    const rate = Number(group?.purchase_rate);
    return Number.isFinite(rate) && rate > 0 ? rate : null;
}

function platformAmounts(row: PartnerModelPricingRow, options: Record<string, unknown>, ratio: number | null) {
    if (ratio === null) return [];
    if (row.basis === 'image_resolution')
        return row.cells.flatMap((cell): PartnerAdminPriceAmount[] =>
            cell.condition && cell.base_cny != null
                ? [
                      {
                          key: cell.condition,
                          label: cell.label,
                          unit: 'image',
                          amount: scalePricingAmount(cell.base_cny, ratio),
                      },
                  ]
                : [],
        );
    if (row.basis === 'fixed_video_second')
        return secondPriceAmounts(
            row.fixed_second_platform_base_cny == null
                ? null
                : scalePricingAmount(row.fixed_second_platform_base_cny, ratio),
        );
    try {
        if (row.model === AIGAS_AUDIO_MODEL) {
            const details = advancedSyncPrice(syncPricesFromOptions(options), row.model, ratio, AIGAS_AUDIO_PLUGIN_KEY)
                ?.price?.billing_details;
            if (details?.mode !== 'media' || details.unit !== 'cny_per_request' || details.default_price == null)
                return [];
            return [{ key: 'call', label: '每次', unit: 'call' as const, amount: details.default_price }];
        }
        const base = readBasePrice(options, row.model, row.billing_group);
        if (!base) return [];
        const cells = flattenBase(base, BASE_FX * ratio).cells;
        return base.mode === 'per_call' && base.unit === 'image'
            ? cells.map((cell) => ({ ...cell, unit: 'image' as const }))
            : cells;
    } catch {
        const details = advancedSyncPrice(syncPricesFromOptions(options), row.model, 1, undefined, row.billing_group)
            ?.price?.billing_details;
        if (details?.mode === 'component_token' && !details.scheduled_discount)
            return priceWithGroupRate(row.base_prices, ratio);
        return [];
    }
}

function secondPriceAmounts(amount: number | null | undefined): PartnerAdminPriceAmount[] {
    return amount == null ? [] : [{ key: 'second', label: '', unit: 'second', amount }];
}

function sdPriceRange(rows: SdPrices, key: 'purchase' | 'retail'): [min: number, max: number] | undefined {
    const prices = rows.flatMap((row) => (row.ready && row[key] !== null ? [row[key]] : []));
    return prices.length ? [Math.min(...prices), Math.max(...prices)] : undefined;
}

function imagePriceRange(
    cells: PartnerAdminModelComparison['cells'],
    side: 'purchase_prices' | 'platform_prices',
): [number, number] | undefined {
    const conditions = cells.filter((cell) => Boolean(cell.condition));
    if (!conditions.length || conditions.some((cell) => cell[side].length !== 1 || cell[side][0].unit !== 'image'))
        return undefined;
    const amounts = conditions.map((cell) => cell[side][0].amount);
    return [Math.min(...amounts), Math.max(...amounts)];
}

export async function loadPartnerAdminPriceComparison(
    admin: AdminPrincipal,
    prices: PartnerModelPricingRow[],
    { requirePurchasePrices = false }: { requirePurchasePrices?: boolean } = {},
) {
    if (admin.role !== 'superadmin') return { group_comparisons: [], model_comparisons: [] };

    const costRows = requirePurchasePrices
        ? prices.filter(
              (row) =>
                  row.basis !== 'fixed_video_second' ||
                  !isActiveSdSpecialSku(row.model) ||
                  wanSecondSku.test(row.model),
          )
        : prices;
    const [options, groups, costRules, fixedRules] = await Promise.all([
        getPricingPublishOptions(),
        readGroups(),
        costRows.length ? readCostRules(costRows) : [],
        prisma.platformMediaPricingRule.findMany({
            where: {
                purchase_fixed_cny: { not: null },
                tier: { in: [...new Set(prices.map((row) => row.group_key))] },
                model: {
                    tenant_id: PLATFORM_TENANT_ID,
                    enabled: true,
                    archived: false,
                    slug: { in: [...new Set(prices.map((row) => row.model))] },
                },
            },
            include: { model: true },
        }),
    ]);
    const sdGroupKeys = new Set(
        groups.filter((group) => group.newapi_group === SD_SPECIAL_GROUP).map((group) => group.key),
    );
    const isActiveSdRow = (row: PartnerModelPricingRow) =>
        row.billing_group === SD_SPECIAL_GROUP && sdGroupKeys.has(row.group_key) && isActiveSdSpecialSku(row.model);
    const needsSdCosts = prices.some((row) => row.basis === 'fixed_video_second' && isActiveSdRow(row));
    const sdPrices =
        sdGroupKeys.size > 0 && (!requirePurchasePrices || needsSdCosts)
            ? await loadSdSpecialPrices(admin).catch((error: unknown): SdPrices => {
                  if (requirePurchasePrices) throw error;
                  console.warn('[partner-admin-price-comparison] SD price lookup failed', {
                      name: error instanceof Error ? error.name : typeof error,
                  });
                  return [];
              })
            : [];
    const activeSdPrices = sdPrices.filter((row) => isActiveSdSpecialSku(row.sku));
    const costs = new Map(costRules.map((rule) => [modelKey(rule.tier, rule.model.slug), rule]));
    const groupsByKey = new Map(groups.map((group) => [group.key, group]));
    const sd = new Map(sdPrices.map((price) => [price.sku, price]));
    const fixed = new Map(
        fixedRules.flatMap((rule) => {
            try {
                const mapping = costMapping(rule.model, rule.tier, groups);
                if (mapping.channel_id !== rule.channel_id || mapping.upstream_model !== rule.upstream_model) return [];
                return [[JSON.stringify([rule.tier, rule.model.slug, rule.condition]), rule] as const];
            } catch {
                return [];
            }
        }),
    );
    function fixedPurchase(row: PartnerModelPricingRow, condition: string): PartnerAdminPriceAmount[] | undefined {
        const rule = fixed.get(JSON.stringify([row.group_key, row.model, condition]));
        if (!rule || rule.purchase_fixed_cny === null) return undefined;
        const unit =
            row.basis === 'official_video_token'
                ? 'million_tokens'
                : row.basis === 'image_resolution'
                  ? 'image'
                  : row.basis === 'fixed_video_second'
                    ? 'second'
                    : row.base_prices[0]?.unit;
        if (!unit || (unit !== rule.unit && !(unit === 'call' && rule.unit === 'image'))) return undefined;
        const key =
            row.basis === 'image_resolution' || row.basis === 'official_video_token'
                ? condition
                : row.basis === 'fixed_video_second'
                  ? 'second'
                  : row.base_prices[0]?.key;
        if (!key || (row.basis === 'native' && unit !== 'call')) return undefined;
        return [{ key, unit, amount: Number(rule.purchase_fixed_cny), label: '' }];
    }
    const model_comparisons: PartnerAdminModelComparison[] = prices.map((row) => {
        const platformRatio = readPlatformRatio(row.billing_group, options);
        const platform = platformAmounts(row, options, platformRatio);
        const cost = recordedCost(costs.get(modelKey(row.group_key, row.model)), groups);
        const purchaseRatio = readPurchaseRatio(groupsByKey.get(row.group_key));
        return {
            group_key: row.group_key,
            model: row.model,
            cells: row.cells.map(({ condition }) => {
                if (
                    row.basis === 'fixed_video_second' &&
                    !wanSecondSku.test(row.model) &&
                    (sd.has(row.model) || isActiveSdSpecialSku(row.model))
                ) {
                    const special = sd.get(row.model);
                    const explicitPurchase = fixedPurchase(row, condition);
                    const purchaseMarkupEligible = Boolean(
                        explicitPurchase?.length === 1 || (special?.ready && isActiveSdRow(row)),
                    );
                    const purchasePrices = explicitPurchase ?? secondPriceAmounts(special?.purchase);
                    return {
                        condition,
                        purchase_markup_eligible: purchaseMarkupEligible,
                        purchase_prices: requirePurchasePrices && !purchaseMarkupEligible ? [] : purchasePrices,
                        platform_prices: secondPriceAmounts(special?.ready ? special.retail : null),
                    };
                }
                if (row.basis === 'fixed_video_second') {
                    const recorded =
                        cost?.config.basis === 'video' && cost.config.video_unit === 'second'
                            ? cost.lines.filter((line) => line.unit === 'second' && line.cost != null)
                            : [];
                    const explicitPurchase = fixedPurchase(row, condition);
                    const purchasePrices =
                        explicitPurchase ??
                        (recorded.length === 1
                            ? secondPriceAmounts(recorded[0].cost)
                            : recorded.length > 1
                              ? []
                              : !wanSecondSku.test(row.model) &&
                                  row.fixed_second_platform_base_cny != null &&
                                  purchaseRatio != null
                                ? priceWithGroupRate(
                                      secondPriceAmounts(row.fixed_second_platform_base_cny),
                                      purchaseRatio,
                                  )
                                : []);
                    return {
                        condition,
                        purchase_markup_eligible: purchasePrices.length === 1,
                        purchase_prices: purchasePrices,
                        platform_prices: platform,
                    };
                }
                return {
                    condition,
                    purchase_prices:
                        fixedPurchase(row, condition) ?? purchaseAmounts(row, condition, cost, purchaseRatio),
                    platform_prices:
                        row.basis === 'official_video_token' || row.basis === 'image_resolution'
                            ? platform.filter((amount) => amount.key === condition)
                            : platform,
                };
            }),
        };
    });
    const nativeGroups = new Set(prices.filter((row) => row.basis === 'native').map((row) => row.group_key));
    const conditionalGroups = new Set(
        prices.filter((row) => row.basis === 'official_video_token').map((row) => row.group_key),
    );
    const group_comparisons: PartnerAdminGroupComparison[] = groups.map((group) => {
        const special = group.newapi_group === SD_SPECIAL_GROUP;
        const members = prices.filter((row) => row.group_key === group.key);
        const imageOnly = members.length > 0 && members.every((row) => row.basis === 'image_resolution');
        const secondOnly = members.length > 0 && members.every((row) => row.basis === 'fixed_video_second');
        const secondCells = secondOnly
            ? model_comparisons.filter((row) => row.group_key === group.key).flatMap((row) => row.cells)
            : [];
        const secondRange = (side: 'purchase_prices' | 'platform_prices'): [number, number] | undefined => {
            if (
                !secondCells.length ||
                secondCells.some((cell) => cell[side].length !== 1 || cell[side][0].unit !== 'second')
            )
                return undefined;
            const amounts = secondCells.map((cell) => cell[side][0].amount);
            return [Math.min(...amounts), Math.max(...amounts)];
        };
        const imageCells = imageOnly
            ? model_comparisons.filter((row) => row.group_key === group.key).flatMap((row) => row.cells)
            : [];
        const perCondition =
            group.newapi_group === 'SD官转' ||
            members.some((row) => row.basis === 'image_resolution') ||
            (conditionalGroups.has(group.key) && !nativeGroups.has(group.key));
        return {
            group_key: group.key,
            group_name: group.display_name,
            billing_group: group.newapi_group,
            purchase_ratio: special || perCondition || secondOnly ? null : readPurchaseRatio(group),
            platform_ratio:
                special || perCondition || secondOnly ? null : readPlatformRatio(group.newapi_group, options),
            ...(imageOnly && {
                purchase_image_range: imagePriceRange(imageCells, 'purchase_prices'),
                platform_image_range: imagePriceRange(imageCells, 'platform_prices'),
            }),
            ...(secondOnly
                ? {
                      purchase_second_range: secondRange('purchase_prices'),
                      platform_second_range: secondRange('platform_prices'),
                  }
                : special
                  ? {
                        purchase_second_range: sdPriceRange(activeSdPrices, 'purchase'),
                        platform_second_range: sdPriceRange(activeSdPrices, 'retail'),
                    }
                  : {}),
        };
    });
    return { group_comparisons, model_comparisons };
}
