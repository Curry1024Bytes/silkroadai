import 'server-only';

import type { Prisma } from '@prisma/client';
import { BASE_FX, type EditableBasePrice } from '@/lib/admin/pricing-simple-core';
import { calculateCostPricing, pricingCostConfigSchema } from '@/lib/admin/pricing-cost';
import { costMapping } from '@/lib/admin/pricing-cost-store';
import { PricingPublishError } from '@/lib/admin/pricing-publish-lock';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { roundPrice } from '@/lib/customer-pricing/math';
import { markupWholesaleRatio, purchaseMarkupRatio } from './purchase-markup';
import type { PartnerModelPricingRow } from './model-pricing-types';
import { markupSnapshotSchema, type PartnerWholesaleTier } from './model-pricing';
import { assertPartnerPriceChangeSafe } from './pricing-request-guard';
import { resyncPartnerPricing } from './pricing-sync';
import { platformMediaGateRevision } from './platform-media-publication';

async function imagePriceContext(tx: Prisma.TransactionClient, modelName: string) {
    const [models, groups] = await Promise.all([
        tx.catalogModel.findMany({
            where: { tenant_id: PLATFORM_TENANT_ID, archived: false },
        }),
        tx.channelGroup.findMany({ where: { tenant_id: PLATFORM_TENANT_ID, enabled: true } }),
    ]);
    const mappings = models.flatMap((model) =>
        groups.flatMap((group) => {
            try {
                const mapping = costMapping(model, group.key, groups, { allowPending: true });
                return mapping.upstream_model === modelName ? [{ model, group, mapping }] : [];
            } catch {
                return [];
            }
        }),
    );
    const groupKeys = [...new Set(mappings.map(({ group }) => group.key))];
    const [defaults, manual, templateDefaults, templateModels, costs, fixedCosts] = await Promise.all([
        tx.partnerModelGroupDefault.findMany({ where: { group_key: { in: groupKeys } } }),
        tx.partnerModelPrice.findMany({
            where: { model: modelName, group_key: { in: groupKeys } },
            select: {
                tenant_id: true,
                group_key: true,
                condition: true,
                retail_ratio: true,
                retail_fixed_cny: true,
                retail_fixed_unit: true,
            },
        }),
        tx.partnerWholesaleTierGroupDefault.findMany({ where: { group_key: { in: groupKeys } } }),
        tx.partnerWholesaleTierModelPrice.findMany({
            where: { model: modelName, group_key: { in: groupKeys } },
        }),
        tx.pricingCostRule.findMany({
            where: { model_id: { in: models.map((model) => model.id) }, tier: { in: groupKeys } },
        }),
        tx.platformMediaPricingRule.findMany({
            where: {
                model_id: { in: models.map((model) => model.id) },
                tier: { in: groupKeys },
                unit: 'image',
                purchase_fixed_cny: { not: null },
            },
        }),
    ]);
    const configuredTiers = [
        ...new Set([...templateDefaults.map((row) => row.tier), ...templateModels.map((row) => row.tier)]),
    ] as PartnerWholesaleTier[];
    const tierPartners = configuredTiers.length
        ? await tx.tenant.findMany({
              where: { partner_owner_id: { not: null }, partner_wholesale_tier: { in: configuredTiers } },
              select: { id: true, partner_wholesale_tier: true },
              orderBy: { id: 'asc' },
          })
        : [];
    const tenants = [
        ...new Set([...defaults, ...manual].map((row) => row.tenant_id).concat(tierPartners.map((row) => row.id))),
    ]
        .filter((id) => id !== PLATFORM_TENANT_ID)
        .sort();
    return { mappings, defaults, manual, templateDefaults, templateModels, tierPartners, costs, fixedCosts, tenants };
}

export interface PartnerImagePriceGate {
    tenantId: string;
    revision: number;
    platformOwned?: boolean;
}

async function gatePartnerImagePrices(tx: Prisma.TransactionClient, tenants: string[]) {
    for (const tenantId of tenants) {
        const revision = platformMediaGateRevision(tenantId);
        const guarded = await tx.tenant.updateMany({
            where: {
                id: tenantId,
                ...(revision == null
                    ? { partner_price_sync_pending: false }
                    : {
                          partner_price_sync_pending: true,
                          price_revision: revision,
                      }),
            },
            data: { partner_price_sync_pending: true, ...(revision == null && { price_revision: { increment: 1 } }) },
        });
        if (guarded.count !== 1)
            throw new PricingPublishError(
                'partner_pricing_pending',
                '有代理定价尚未完成同步，请先恢复同步再发布图片价格。',
            );
        await assertPartnerPriceChangeSafe(tx, tenantId);
    }
}

/** Persist the pending admission flags independently of the later remote write. */
export async function preparePartnerImagePricePublication(
    tx: Prisma.TransactionClient,
    modelName: string,
): Promise<PartnerImagePriceGate[]> {
    const { tenants } = await imagePriceContext(tx, modelName);
    await gatePartnerImagePrices(tx, tenants);
    const rows = await tx.tenant.findMany({
        where: { id: { in: tenants }, partner_price_sync_pending: true },
        select: { id: true, price_revision: true },
    });
    if (rows.length !== tenants.length)
        throw new PricingPublishError('partner_pricing_pending', '无法核对代理定价保护状态。');
    return rows.map((row) => ({
        tenantId: row.id,
        revision: row.price_revision,
        ...(platformMediaGateRevision(row.id) !== undefined && { platformOwned: true }),
    }));
}

/** Stage affected partner tariffs while the publication mutex and tenant rows remain locked. */
export async function stagePartnerImagePricePublication(
    tx: Prisma.TransactionClient,
    modelName: string,
    base: EditableBasePrice,
    prepared?: PartnerImagePriceGate[],
    purchaseOverrides?: { tier: string; amounts: ReadonlyMap<string, number | null> },
): Promise<string[]> {
    const { mappings, defaults, manual, templateDefaults, templateModels, tierPartners, costs, fixedCosts, tenants } =
        await imagePriceContext(tx, modelName);
    if (!prepared) await gatePartnerImagePrices(tx, tenants);
    else {
        if (tenants.length !== prepared.length || tenants.some((id) => !prepared.some((gate) => gate.tenantId === id)))
            throw new PricingPublishError('partner_pricing_pending', '受影响代理已变化，请重新准备价格发布。');
        for (const gate of prepared) {
            const wrapperRevision = platformMediaGateRevision(gate.tenantId);
            if (wrapperRevision !== undefined && wrapperRevision !== gate.revision)
                throw new PricingPublishError('partner_pricing_pending', '代理定价保护版本已变化。');
            const locked = await tx.tenant.updateMany({
                where: { id: gate.tenantId, price_revision: gate.revision, partner_price_sync_pending: true },
                // Discard markup refreshes that observed a half-published base
                // while this job's durable admission gate was active.
                data: {
                    partner_price_sync_pending: true,
                    ...(wrapperRevision === undefined && { price_revision: { increment: 1 } }),
                },
            });
            if (locked.count !== 1)
                throw new PricingPublishError('partner_pricing_pending', '代理定价保护状态已变化。');
            await assertPartnerPriceChangeSafe(tx, gate.tenantId);
        }
    }
    const nextSnapshots = new Map<string, Array<{ model: string; condition: string; ratio: number }>>();
    const snapshotsToPersist: Array<{
        tier: PartnerWholesaleTier;
        group_key: string;
        ratios: Array<{ model: string; condition: string; ratio: number }>;
    }> = [];
    const baseConditions =
        base.mode === 'image_resolution' ? base.cells.map((cell) => cell.resolution.toLowerCase()) : [];

    for (const defaultsRow of templateDefaults) {
        if (defaultsRow.purchase_markup_percent == null) continue;
        const { model, group, mapping } = mappings.find(({ group }) => group.key === defaultsRow.group_key)!;
        const previous = markupSnapshotSchema.safeParse(defaultsRow.purchase_markup_ratios);
        if (!previous.success) throw new PricingPublishError('partner_markup_invalid', '代理采购加价配置无法核对。');
        const ratios = previous.data.filter((entry) => entry.model !== modelName);
        if (base.mode === 'image_resolution') {
            const rule = costs.find((rule) => rule.model_id === model.id && rule.tier === group.key);
            const recorded =
                rule?.upstream_model === modelName && rule.channel_id === mapping.channel_id
                    ? pricingCostConfigSchema.safeParse(rule.config)
                    : null;
            const config = recorded?.success && recorded.data.basis === 'image' ? recorded.data : null;
            const lines = config ? calculateCostPricing(config).lines : [];
            const row: PartnerModelPricingRow = {
                group_key: group.key,
                group_name: group.display_name,
                billing_group: group.newapi_group,
                model: modelName,
                display_name: model.display_name,
                basis: 'image_resolution',
                reference_source: null,
                base_prices: [],
                cells: base.cells.map((cell) => ({
                    condition: cell.resolution.toLowerCase(),
                    label: cell.resolution,
                    base_cny: roundPrice(cell.price * BASE_FX),
                    wholesale_ratio: null,
                    retail_ratio: null,
                    owner_ratio: null,
                    effective_wholesale_ratio: null,
                    effective_retail_ratio: null,
                    effective_owner_ratio: null,
                })),
            };
            for (const cell of row.cells) {
                const variants =
                    config?.variants.filter((variant) => variant.resolution.toLowerCase() === cell.condition) ?? [];
                const legacy = variants.length === 1 ? lines.find((line) => line.key === variants[0].key)?.cost : null;
                const fixed = fixedCosts.find(
                    (rule) =>
                        rule.model_id === model.id &&
                        rule.tier === group.key &&
                        rule.condition === cell.condition &&
                        rule.channel_id === mapping.channel_id &&
                        rule.upstream_model === modelName &&
                        rule.unit === 'image',
                );
                // A simultaneous classified procurement edit has precedence over the committed rule.
                // Clearing that override restores the verified legacy procurement value.
                const proposed = purchaseOverrides?.tier === group.key && purchaseOverrides.amounts.has(cell.condition);
                const fixedCost = proposed
                    ? purchaseOverrides.amounts.get(cell.condition)
                    : fixed?.purchase_fixed_cny == null
                      ? null
                      : Number(fixed.purchase_fixed_cny);
                const cost = fixedCost ?? legacy;
                if (cost == null) continue;
                const ratio = purchaseMarkupRatio(
                    row,
                    cell.condition,
                    [{ key: cell.condition, unit: 'image', label: '', amount: cost }],
                    Number(defaultsRow.purchase_markup_percent),
                );
                if (ratio != null) ratios.push({ model: modelName, condition: cell.condition, ratio });
            }
        }
        ratios.sort((a, b) => a.model.localeCompare(b.model) || a.condition.localeCompare(b.condition));
        nextSnapshots.set(`${defaultsRow.tier}\u0000${defaultsRow.group_key}`, ratios);
        snapshotsToPersist.push({ tier: defaultsRow.tier, group_key: defaultsRow.group_key, ratios });
    }

    if (base.mode === 'image_resolution' && baseConditions.length) {
        const retailGroups = new Map(defaults.map((row) => [`${row.tenant_id}\u0000${row.group_key}`, row]));
        const tenantModels = new Map(
            manual.map((row) => [`${row.tenant_id}\u0000${row.group_key}\u0000${row.condition}`, row]),
        );
        const templateModelRates = new Map(
            templateModels.map((row) => [`${row.tier}\u0000${row.group_key}\u0000${row.condition}`, row]),
        );
        const templateGroupRates = new Map(templateDefaults.map((row) => [`${row.tier}\u0000${row.group_key}`, row]));
        const tierByTenant = new Map(tierPartners.map((row) => [row.id, row.partner_wholesale_tier]));
        for (const tenantId of tenants) {
            const tier = tierByTenant.get(tenantId);
            if (!tier) continue;
            for (const { group } of mappings) {
                const templateDefault = templateGroupRates.get(`${tier}\u0000${group.key}`);
                const retailDefault = retailGroups.get(`${tenantId}\u0000${group.key}`);
                for (const condition of baseConditions) {
                    const own = tenantModels.get(`${tenantId}\u0000${group.key}\u0000${condition}`);
                    const fallback = tenantModels.get(`${tenantId}\u0000${group.key}\u0000`);
                    const exactRow = templateModelRates.get(`${tier}\u0000${group.key}\u0000${condition}`);
                    const fallbackRow = templateModelRates.get(`${tier}\u0000${group.key}\u0000`);
                    const priceBase = roundPrice(
                        base.cells.find((cell) => cell.resolution.toLowerCase() === condition)!.price * BASE_FX,
                    );
                    const wholesaleRow = exactRow ?? fallbackRow;
                    if (wholesaleRow?.wholesale_fixed_cny != null && wholesaleRow.wholesale_fixed_unit !== 'image') {
                        throw new PricingPublishError(
                            'partner_wholesale_unit_mismatch',
                            `图片价格发布需要先核对 ${group.key}/${modelName} ${condition} 的代理固定拿货价单位。`,
                        );
                    }
                    const manualWholesale =
                        wholesaleRow?.wholesale_fixed_cny != null && wholesaleRow.wholesale_fixed_unit === 'image'
                            ? Number(wholesaleRow.wholesale_fixed_cny) / priceBase
                            : wholesaleRow?.wholesale_ratio == null
                              ? undefined
                              : Number(wholesaleRow.wholesale_ratio);
                    const snapshot = nextSnapshots.get(`${tier}\u0000${group.key}`);
                    const calculated = snapshot?.find(
                        (entry) => entry.model === modelName && entry.condition === condition,
                    )?.ratio;
                    const wholesale =
                        manualWholesale ??
                        (templateDefault?.purchase_markup_percent != null
                            ? calculated
                            : templateDefault?.wholesale_ratio == null
                              ? undefined
                              : Number(templateDefault.wholesale_ratio));
                    const retailRow = own?.retail_fixed_cny != null || own?.retail_ratio != null ? own : fallback;
                    if (retailRow?.retail_fixed_cny != null && retailRow.retail_fixed_unit !== 'image') {
                        throw new PricingPublishError(
                            'partner_retail_unit_mismatch',
                            `图片价格发布需要先核对代理 ${tenantId} 的 ${group.key}/${modelName} ${condition} 固定零售价单位。`,
                        );
                    }
                    const explicitRetail =
                        retailRow?.retail_fixed_cny != null
                            ? Number(retailRow.retail_fixed_cny) / priceBase
                            : retailRow?.retail_ratio;
                    const retail =
                        explicitRetail == null
                            ? retailDefault?.retail_markup_percent == null || wholesale == null
                                ? retailDefault?.retail_ratio == null
                                    ? undefined
                                    : Number(retailDefault.retail_ratio)
                                : markupWholesaleRatio(wholesale, Number(retailDefault.retail_markup_percent))
                            : Number(explicitRetail);
                    if (wholesale != null && retail != null && retail < wholesale)
                        throw new PricingPublishError(
                            'partner_retail_below_wholesale',
                            `图片价格发布将使代理 ${tenantId} 的 ${group.key}/${modelName} ${condition} 零售价低于拿货价。`,
                        );
                }
            }
        }
    }

    for (const snapshot of snapshotsToPersist) {
        await tx.partnerWholesaleTierGroupDefault.update({
            where: { tier_group_key: { tier: snapshot.tier, group_key: snapshot.group_key } },
            data: { purchase_markup_ratios: snapshot.ratios },
        });
    }
    return tenants;
}

/** Pending markers survive a failed remote reconciliation and the existing scheduler retries them. */
export async function finishPartnerImagePricePublication(tenantIds: string[]): Promise<string[]> {
    const pending: string[] = [];
    for (const tenantId of tenantIds) {
        if (platformMediaGateRevision(tenantId) !== undefined) {
            pending.push(tenantId);
            continue;
        }
        try {
            await resyncPartnerPricing(tenantId);
        } catch (error) {
            pending.push(tenantId);
            console.warn('[partner-price-publication] native sync deferred', {
                tenantId,
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }
    return pending;
}
