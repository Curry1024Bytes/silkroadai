import 'server-only';

import type { Prisma } from '@prisma/client';
import { BASE_FX, type EditableBasePrice } from '@/lib/admin/pricing-simple-core';
import { calculateCostPricing, pricingCostConfigSchema } from '@/lib/admin/pricing-cost';
import { costMapping } from '@/lib/admin/pricing-cost-store';
import { PricingPublishError } from '@/lib/admin/pricing-publish-lock';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { roundPrice } from '@/lib/customer-pricing/math';
import { purchaseMarkupRatio } from './purchase-markup';
import type { PartnerModelPricingRow } from './model-pricing-types';
import { markupSnapshotSchema } from './model-pricing';
import { assertPartnerPriceChangeSafe } from './pricing-request-guard';
import { resyncPartnerPricing } from './pricing-sync';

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
    const [defaults, manual, costs] = await Promise.all([
        tx.partnerModelGroupDefault.findMany({ where: { group_key: { in: groupKeys } } }),
        tx.partnerModelPrice.findMany({
            where: { model: modelName, group_key: { in: groupKeys } },
            select: { tenant_id: true },
        }),
        tx.pricingCostRule.findMany({
            where: { model_id: { in: models.map((model) => model.id) }, tier: { in: groupKeys } },
        }),
    ]);
    const tenants = [...new Set([...defaults, ...manual].map((row) => row.tenant_id))]
        .filter((id) => id !== PLATFORM_TENANT_ID)
        .sort();
    return { mappings, defaults, costs, tenants };
}

export interface PartnerImagePriceGate {
    tenantId: string;
    revision: number;
}

async function gatePartnerImagePrices(tx: Prisma.TransactionClient, tenants: string[]) {
    for (const tenantId of tenants) {
        const guarded = await tx.tenant.updateMany({
            where: { id: tenantId, partner_price_sync_pending: false },
            data: { partner_price_sync_pending: true, price_revision: { increment: 1 } },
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
    return rows.map((row) => ({ tenantId: row.id, revision: row.price_revision }));
}

/** Stage affected partner tariffs while the publication mutex and tenant rows remain locked. */
export async function stagePartnerImagePricePublication(
    tx: Prisma.TransactionClient,
    modelName: string,
    base: EditableBasePrice,
    prepared?: PartnerImagePriceGate[],
): Promise<string[]> {
    const { mappings, defaults, costs, tenants } = await imagePriceContext(tx, modelName);
    if (!prepared) await gatePartnerImagePrices(tx, tenants);
    else {
        if (tenants.length !== prepared.length || tenants.some((id) => !prepared.some((gate) => gate.tenantId === id)))
            throw new PricingPublishError('partner_pricing_pending', '受影响代理已变化，请重新准备价格发布。');
        for (const gate of prepared) {
            const locked = await tx.tenant.updateMany({
                where: { id: gate.tenantId, price_revision: gate.revision, partner_price_sync_pending: true },
                // Discard markup refreshes that observed a half-published base
                // while this job's durable admission gate was active.
                data: { partner_price_sync_pending: true, price_revision: { increment: 1 } },
            });
            if (locked.count !== 1)
                throw new PricingPublishError('partner_pricing_pending', '代理定价保护状态已变化。');
            await assertPartnerPriceChangeSafe(tx, gate.tenantId);
        }
    }
    for (const defaultsRow of defaults) {
        if (defaultsRow.purchase_markup_percent == null || !tenants.includes(defaultsRow.tenant_id)) continue;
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
            if (recorded?.success && recorded.data.basis === 'image') {
                const lines = calculateCostPricing(recorded.data).lines;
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
                    const variants = recorded.data.variants.filter(
                        (variant) => variant.resolution.toLowerCase() === cell.condition,
                    );
                    const cost =
                        variants.length === 1 ? lines.find((line) => line.key === variants[0].key)?.cost : null;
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
        }
        ratios.sort((a, b) => a.model.localeCompare(b.model) || a.condition.localeCompare(b.condition));
        await tx.partnerModelGroupDefault.update({
            where: { tenant_id_group_key: { tenant_id: defaultsRow.tenant_id, group_key: defaultsRow.group_key } },
            data: { purchase_markup_ratios: ratios },
        });
    }
    return tenants;
}

/** Pending markers survive a failed remote reconciliation and the existing scheduler retries them. */
export async function finishPartnerImagePricePublication(tenantIds: string[]): Promise<string[]> {
    const pending: string[] = [];
    for (const tenantId of tenantIds) {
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
