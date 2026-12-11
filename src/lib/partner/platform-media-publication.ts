import 'server-only';

import { prisma } from '@/lib/db';
import { assertPricingCatalogWritable, PricingPublishError } from '@/lib/admin/pricing-publish-lock';
import { platformMediaPublicationContext, withPlatformMediaPublication } from '@/lib/admin/platform-media-lock';
import { assertPartnerPriceChangeSafe } from './pricing-request-guard';

export function platformMediaGateRevision(tenantId: string) {
    return platformMediaPublicationContext()?.gates.get(tenantId);
}

export function updatePlatformMediaGateRevision(tenantId: string, revision: number) {
    const gates = platformMediaPublicationContext()?.gates;
    if (gates?.has(tenantId)) gates.set(tenantId, revision);
}

/** Preflight before changing a platform cost or native formula. Pending flags are
 * committed first, and remain durable if the publisher disconnects or fails. */
export async function withPlatformMediaPartnerReprice<T>(groupKeys: string[], work: () => Promise<T>): Promise<T> {
    const keySet = [...new Set(groupKeys)];
    return withPlatformMediaPublication(
        async () => {
            const context = platformMediaPublicationContext()!;
            await prisma.$transaction(
                async (tx) => {
                    await assertPricingCatalogWritable(tx);
                    const [defaults, modelPrices, tierDefaults, tierPrices] = await Promise.all([
                        tx.partnerModelGroupDefault.findMany({
                            where: { group_key: { in: keySet } },
                            select: { tenant_id: true },
                        }),
                        tx.partnerModelPrice.findMany({
                            where: { group_key: { in: keySet } },
                            select: { tenant_id: true },
                        }),
                        tx.partnerWholesaleTierGroupDefault.findMany({
                            where: { group_key: { in: keySet } },
                            select: { tier: true },
                        }),
                        tx.partnerWholesaleTierModelPrice.findMany({
                            where: { group_key: { in: keySet } },
                            select: { tier: true },
                        }),
                    ]);
                    const tenants = await tx.tenant.findMany({
                        where: {
                            partner_owner_id: { not: null },
                            OR: [
                                { id: { in: [...new Set([...defaults, ...modelPrices].map((row) => row.tenant_id))] } },
                                {
                                    partner_wholesale_tier: {
                                        in: [...new Set([...tierDefaults, ...tierPrices].map((row) => row.tier))],
                                    },
                                },
                            ],
                        },
                        select: { id: true, price_revision: true },
                        orderBy: { id: 'asc' },
                    });
                    for (const tenant of tenants) {
                        const result = await tx.tenant.updateMany({
                            where: {
                                id: tenant.id,
                                price_revision: tenant.price_revision,
                                partner_price_sync_pending: false,
                            },
                            data: { partner_price_sync_pending: true, price_revision: { increment: 1 } },
                        });
                        if (result.count !== 1)
                            throw new PricingPublishError(
                                'partner_pricing_pending',
                                '有代理价格等待同步，请稍后重试。',
                            );
                        await assertPartnerPriceChangeSafe(tx, tenant.id);
                        context.gates.set(tenant.id, tenant.price_revision + 1);
                    }
                },
                { timeout: 30000 },
            );
            let result: T;
            try {
                result = await work();
            } catch (error) {
                // Reconcile the verified state below, even if only part of a publication succeeded.
                await reconcileGates(keySet, context.gates).catch(() => undefined);
                throw error;
            }
            await reconcileGates(keySet, context.gates);
            return result;
        },
        () => new PricingPublishError('pricing_publish_busy', '媒体价格正在发布，请稍后重试。'),
    );
}

async function reconcileGates(groupKeys: string[], gates: Map<string, number>) {
    if (!gates.size) return;
    const { refreshPartnerPurchaseMarkups } = await import('./model-pricing');
    const { resyncPartnerPricing } = await import('./pricing-sync');
    await refreshPartnerPurchaseMarkups({ groupKeys, gatedRevisions: gates });
    for (const tenantId of gates.keys()) await resyncPartnerPricing(tenantId);
}
