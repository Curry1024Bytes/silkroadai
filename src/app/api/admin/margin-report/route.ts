import { NextRequest, NextResponse } from 'next/server';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { buildActualMargin, type MarginChargeDetail } from '@/lib/billing/actual-margin';
import { loadMarginEvents, MarginSourceError } from '@/lib/billing/margin-source';
import { buildProfitOverview, buildProfitTransactions, type PartnerMarginEvent } from '@/lib/billing/profit-overview';
import { prisma } from '@/lib/db';
import {
    isSdSpecialLegacyModel,
    sdSpecialPublicModelForSku,
    sdSpecialTaskModelForSku,
    SD_SPECIAL_GROUP,
} from '@/lib/sd-special-video';

export const runtime = 'nodejs';
const day = 86_400;
const tz = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });

function startOfDay(value: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
    const millis = Date.parse(value + 'T00:00:00+08:00');
    return Number.isFinite(millis) && tz.format(new Date(millis)) === value ? millis / 1_000 : NaN;
}

export async function GET(request: NextRequest) {
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);
    const params = request.nextUrl.searchParams;
    const today = tz.format(new Date());
    const lastDay = startOfDay(params.get('end') ?? today);
    const start = params.has('start') ? startOfDay(params.get('start') ?? '') : lastDay - 29 * day;
    const end = lastDay + day;
    if (
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        end <= start ||
        end - start > 93 * day ||
        start < startOfDay('2026-08-25')
    ) {
        return NextResponse.json({ error: 'invalid_period' }, { status: 400 });
    }

    try {
        const [users, catalog, groupRows, replicas] = await Promise.all([
            prisma.user.findMany({
                where: { newapi_user_id: { not: null } },
                select: { id: true, newapi_user_id: true, tenant_id: true, email: true, nickname: true },
            }),
            prisma.catalogModel.findMany({
                where: { enabled: true, archived: false },
                select: { slug: true, display_name: true, upstream_map: true },
            }),
            prisma.channelGroup.findMany({
                select: { key: true, newapi_group: true, display_name: true, enabled: true, tenant_id: true },
            }),
            prisma.customerModelBillingGroup.findMany({
                select: { internal_group: true, public_group: true, replica_channel_ids: true },
            }),
        ]);
        const { events, tasks } = await loadMarginEvents(
            users.flatMap(({ newapi_user_id: id }) => (id == null ? [] : [id])),
            start,
            end,
        );
        const tenantIds = [...new Set(users.flatMap((user) => (user.tenant_id ? [user.tenant_id] : [])))];
        const userIds = users.map((user) => user.id);
        const tenants =
            tenantIds.length || userIds.length
                ? await prisma.tenant.findMany({
                      where: {
                          OR: [
                              ...(tenantIds.length ? [{ id: { in: tenantIds } }] : []),
                              ...(userIds.length ? [{ partner_owner_id: { in: userIds } }] : []),
                          ],
                      },
                      select: { id: true, brand_name: true, partner_owner_id: true },
                  })
                : [];
        const tenantsById = new Map(tenants.map((tenant) => [tenant.id, tenant]));
        const partnerOwnerIds = new Set(
            tenants.flatMap((tenant) => (tenant.partner_owner_id ? [tenant.partner_owner_id] : [])),
        );
        const ownerTenantsByUser = new Map(
            tenants.flatMap((tenant) => (tenant.partner_owner_id ? [[tenant.partner_owner_id, tenant] as const] : [])),
        );
        const identities = users.flatMap((user) =>
            user.newapi_user_id == null
                ? []
                : [
                      {
                          newapiUserId: user.newapi_user_id,
                          tenantId: user.tenant_id,
                          tenantName: partnerOwnerIds.has(user.id)
                              ? (ownerTenantsByUser.get(user.id)?.brand_name ?? null)
                              : user.tenant_id
                                ? (tenantsById.get(user.tenant_id)?.brand_name ?? null)
                                : null,
                          customerLabel: user.nickname?.trim() || user.email,
                          partnerOwner: partnerOwnerIds.has(user.id),
                      },
                  ],
        );
        const groupNames = new Map(groupRows.map((group) => [group.newapi_group, group.display_name]));
        const platformDescriptions = new Map(
            groupRows
                .filter((group) => group.tenant_id === PLATFORM_TENANT_ID || group.tenant_id === null)
                .map((group) => [group.newapi_group, group.display_name]),
        );
        const groupsByKey = new Map(
            groupRows.filter((group) => group.enabled).map((group) => [group.key, group.newapi_group]),
        );
        const replicaGroups = new Map(
            replicas.flatMap((row) =>
                row.replica_channel_ids.map(
                    (channel) => [JSON.stringify([row.internal_group, channel]), row.public_group] as const,
                ),
            ),
        );

        const activeModels = new Map<string, string>();
        for (const row of catalog) {
            const keys = row.upstream_map && typeof row.upstream_map === 'object' ? Object.keys(row.upstream_map) : [];
            const sdOnly = keys.length > 0 && keys.every((key) => groupsByKey.get(key) === SD_SPECIAL_GROUP);
            const publicModel = sdOnly ? sdSpecialPublicModelForSku(row.slug) : undefined;
            // Suppressed SKUs are listed when historical ledger events exist.
            if (sdOnly && !publicModel && isSdSpecialLegacyModel(row.slug)) continue;
            activeModels.set(publicModel ?? row.slug, publicModel ?? row.display_name);
        }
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
                        status: true,
                        cny_per_unit: true,
                    },
                })),
            );
        }

        const logIds = events.flatMap((event) => {
            const id = Number(event.id);
            return Number.isSafeInteger(id) && id > 0 ? [id] : [];
        });
        const partnerEvents: PartnerMarginEvent[] = [];
        for (let i = 0; i < logIds.length; i += 4_000) {
            const rows = await prisma.partnerRequestEvent.findMany({
                where: { newapi_log_id: { in: logIds.slice(i, i + 4_000) } },
                select: {
                    newapi_log_id: true,
                    request_id: true,
                    retail_cny: true,
                    wholesale_cny: true,
                    request: {
                        select: {
                            owner_call: true,
                            status: true,
                            tenant: { select: { brand_name: true } },
                        },
                    },
                },
            });
            partnerEvents.push(
                ...rows.map((row) => ({
                    logId: String(row.newapi_log_id),
                    requestId: row.request_id,
                    tenantName: row.request.tenant.brand_name,
                    ownerCall: row.request.owner_call,
                    requestStatus: row.request.status,
                    retailCny: row.retail_cny.toString(),
                    wholesaleCny: row.wholesale_cny.toString(),
                })),
            );
        }

        const detailModel = params.get('model');
        const detailChannel = Number(params.get('channel'));
        const detailGroup = params.get('group');
        const detailPage = Math.min(Math.max(Number(params.get('page')) || 1, 1), 8_000);
        const detail =
            detailModel &&
            params.has('channel') &&
            Number.isSafeInteger(detailChannel) &&
            detailGroup &&
            Number.isSafeInteger(detailPage);
        const allCharges: MarginChargeDetail[] = [];
        buildActualMargin(
            events,
            tasks,
            costs,
            start,
            end,
            {
                activeModels: [...activeModels].map(([model, name]) => ({ model, name })),
                modelKey: (model, group) =>
                    group === SD_SPECIAL_GROUP ? (sdSpecialTaskModelForSku(model) ?? model) : model,
                groupPresentation: (group, channel) => {
                    const actualGroup = replicaGroups.get(JSON.stringify([group, channel])) ?? group;
                    const description = platformDescriptions.get(actualGroup);
                    const display = groupNames.get(actualGroup) ?? actualGroup;
                    return {
                        group: actualGroup === group ? display : `${display} · 客户专属`,
                        groupName: actualGroup,
                        groupDescription: [
                            description === actualGroup ? null : description,
                            actualGroup !== group && '客户专属',
                        ]
                            .filter(Boolean)
                            .join(' · '),
                    };
                },
            },
            (_model, _channel, _group, charge) => allCharges.push(charge),
        );
        if (detail) {
            const charges = allCharges.filter(
                (charge) =>
                    charge.model === detailModel && charge.channelId === detailChannel && charge.group === detailGroup,
            );
            const pageSize = 25;
            charges.sort((a, b) => b.time - a.time);
            return NextResponse.json(
                {
                    charges: charges.slice((detailPage - 1) * pageSize, detailPage * pageSize),
                    total: charges.length,
                    pageSize,
                },
                { headers: { 'Cache-Control': 'no-store' } },
            );
        }
        const transactions = buildProfitTransactions(allCharges, partnerEvents, identities, PLATFORM_TENANT_ID);
        if (params.get('view') === 'transactions') {
            const selectedType = params.get('type');
            const filtered =
                selectedType === 'main_customer' ||
                selectedType === 'partner_customer' ||
                selectedType === 'partner_self'
                    ? transactions.filter((transaction) => transaction.business === selectedType)
                    : transactions;
            const pageSize = 25;
            const page = Math.min(Math.max(Number(params.get('page')) || 1, 1), 8_000);
            filtered.sort((a, b) => b.time - a.time || b.id.localeCompare(a.id));
            return NextResponse.json(
                {
                    transactions: filtered.slice((page - 1) * pageSize, page * pageSize),
                    total: filtered.length,
                    page,
                    pageSize,
                },
                { headers: { 'Cache-Control': 'no-store' } },
            );
        }
        const platformUserIds = new Set(
            identities
                .filter(
                    (identity) =>
                        !identity.partnerOwner &&
                        (identity.tenantId == null || identity.tenantId === PLATFORM_TENANT_ID),
                )
                .map((identity) => String(identity.newapiUserId)),
        );
        const report = buildActualMargin(
            events.filter((event) => platformUserIds.has(event.user_id)),
            tasks.filter((task) => platformUserIds.has(task.user_id)),
            costs,
            start,
            end,
            {
                activeModels: [...activeModels].map(([model, name]) => ({ model, name })),
                modelKey: (model, group) =>
                    group === SD_SPECIAL_GROUP ? (sdSpecialTaskModelForSku(model) ?? model) : model,
                groupPresentation: (group, channel) => {
                    const actualGroup = replicaGroups.get(JSON.stringify([group, channel])) ?? group;
                    const description = platformDescriptions.get(actualGroup);
                    const display = groupNames.get(actualGroup) ?? actualGroup;
                    return {
                        group: actualGroup === group ? display : `${display} · 客户专属`,
                        groupName: actualGroup,
                        groupDescription: [
                            description === actualGroup ? null : description,
                            actualGroup !== group && '客户专属',
                        ]
                            .filter(Boolean)
                            .join(' · '),
                    };
                },
            },
        );
        const profitOverview = buildProfitOverview(
            transactions,
            tz.format(new Date(start * 1_000)),
            tz.format(new Date(lastDay * 1_000)),
        );
        return NextResponse.json(
            {
                ...report,
                profitOverview,
                start: tz.format(new Date(start * 1_000)),
                end: tz.format(new Date(lastDay * 1_000)),
            },
            { headers: { 'Cache-Control': 'no-store' } },
        );
    } catch (error) {
        const reason = error instanceof MarginSourceError ? error.reason : 'report_unavailable';
        return NextResponse.json({ error: reason }, { status: reason === 'range_too_large' ? 422 : 503 });
    }
}
