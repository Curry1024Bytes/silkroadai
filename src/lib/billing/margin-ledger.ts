import 'server-only';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { prisma } from '@/lib/db';
import type { MarginEvent, MarginTask } from './actual-margin';
import { createMarginEstimator } from './margin-estimate';

export async function loadProcurement() {
    const [groups, replicas, rates, fixed, revisions, monitors] = await Promise.all([
        prisma.channelGroup.findMany({
            where: { OR: [{ tenant_id: PLATFORM_TENANT_ID }, { tenant_id: null }] },
            select: {
                key: true,
                newapi_group: true,
                display_name: true,
                enabled: true,
                newapi_channel_ids: true,
                purchase_rate: true,
                created_at: true,
                updated_at: true,
            },
        }),
        prisma.customerModelBillingGroup.findMany({
            select: {
                internal_group: true,
                public_group: true,
                replica_channel_ids: true,
                source_channel_ids: true,
                model_name: true,
            },
        }),
        prisma.adminAuditLog.findMany({
            where: { action: 'pricing_tier_purchase_rate' },
            select: { target: true, params: true, created_at: true },
            orderBy: { created_at: 'desc' },
        }),
        prisma.marginMediaPrice.findMany({ orderBy: [{ effective_at: 'desc' }, { id: 'desc' }] }),
        prisma.pricingCostRuleRevision.findMany({
            select: {
                rule: { select: { tier: true } },
                channel_id: true,
                upstream_model: true,
                created_at: true,
                config: true,
            },
            orderBy: [{ created_at: 'desc' }, { revision: 'desc' }],
        }),
        prisma.modelQualityRoundKey.groupBy({ by: ['newapi_user_id'] }),
    ]);
    const estimateCost = createMarginEstimator(groups, replicas, { rates, fixed, revisions });
    return { groups, replicas, estimateCost, monitorIds: monitors.map((row) => row.newapi_user_id) };
}

export async function loadMarginCosts(events: MarginEvent[], tasks: MarginTask[]) {
    const ids = new Set<string>();
    for (const event of events) {
        for (const id of [event.task_id, event.request_id, event.upstream_request_id])
            if (id?.trim()) ids.add(id.trim());
    }
    for (const task of tasks) if (task.upstream_task_id) ids.add(task.upstream_task_id);
    const refs = [...ids];
    const costs = [];
    for (let i = 0; i < refs.length; i += 4_000) {
        costs.push(
            ...(await prisma.upstreamMarginCost.findMany({
                where: { reference_id: { in: refs.slice(i, i + 4_000) } },
                select: {
                    channel_id: true,
                    reference_kind: true,
                    reference_id: true,
                    amount: true,
                    estimate_cny: true,
                    verified_at: true,
                    status: true,
                    cny_per_unit: true,
                },
            })),
        );
    }

    return costs;
}

export function relayOwners() {
    return prisma.partnerOwnerRelayIdentity.findMany({
        where: { newapi_user_id: { not: null } },
        select: { tenant_id: true, newapi_user_id: true, tenant: { select: { brand_name: true } } },
    });
}
