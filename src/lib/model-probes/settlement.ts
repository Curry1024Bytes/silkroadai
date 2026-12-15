import 'server-only';
import { Prisma, type ModelPlatformProbe, type ModelQualityRoundKey } from '@prisma/client';
import { prisma } from '@/lib/db';
import { queryLogs, type NewApiUsageLog } from '@/lib/newapi/client';
import { quotaToCny } from '@/lib/newapi/quota-units';
import { cleanupProbeLeases } from '@/lib/model-quality/temporary-key';
import { PREPARATION_TIME } from './budget';
import { DAY, MINUTE } from './plan';
import { PROBE_TIMEOUT_MS } from './protocol';

type SentProbe = ModelPlatformProbe & { lease: ModelQualityRoundKey };

// A probe lease permits exactly one dispatch. The header ID can differ from the consumption ID.
// Look up its unique key name and require an exact owner/token/group match even if upstream ignores filters.
export function receiptRows(probe: SentProbe, items: NewApiUsageLog[]) {
    const lease = probe.lease;
    if (!probe.sent_at || !lease.newapi_token_id || lease.config_id !== null || lease.id !== probe.id) return null;
    const byId = new Map<number, NewApiUsageLog>();
    for (const row of items) {
        if (row.user_id !== lease.newapi_user_id || row.token_id !== lease.newapi_token_id) continue;
        if (
            row.group !== lease.newapi_group ||
            row.token_name !== lease.token_name ||
            !Number.isSafeInteger(row.id) ||
            !Number.isSafeInteger(row.quota) ||
            row.quota < 0 ||
            !row.request_id ||
            ![2, 5, 6].includes(row.type)
        )
            return null;
        byId.set(row.id, row);
    }
    const rows = [...byId.values()];
    const ids = new Set(rows.map((row) => row.request_id));
    if (ids.size !== (probe.proxy_retried ? 2 : 1)) return null;
    if (!rows.some((row) => row.type === 2)) {
        // A channel-error log on its own isn't proof a timed-out relay finished without charge.
        if (
            probe.state !== 'failed' ||
            !probe.request_id ||
            !rows.some((row) => row.type === 5 && row.request_id === probe.request_id)
        )
            return null;
    }
    return rows;
}

export async function settleProbe(probe: SentProbe) {
    const { lease } = probe;
    if (!lease.newapi_token_id || !probe.sent_at) return;
    const logs = await queryLogs({
        user_id: lease.newapi_user_id,
        token_id: lease.newapi_token_id,
        token_name: lease.token_name,
        page_size: 50,
    });
    if (logs.items.length >= 50 || logs.items.length !== logs.total) return;
    const rows = receiptRows(probe, logs.items);
    if (!rows) return;
    let quota = 0;
    for (const requestId of new Set(rows.map((row) => row.request_id))) {
        const group = rows.filter((row) => row.request_id === requestId);
        const charged = group.filter((row) => row.type === 2).reduce((sum, row) => sum + row.quota, 0);
        if (!charged) continue;
        const refunded = group.filter((row) => row.type === 6).reduce((sum, row) => sum + row.quota, 0);
        const credit = await prisma.rechargeLog.findFirst({
            where: {
                newapi_user_id: lease.newapi_user_id,
                source: 'refund',
                note: { startsWith: '[stream-fail]', endsWith: ` request_id=${requestId}` },
            },
            select: { newapi_quota_added: true },
        });
        quota += Math.max(0, charged - Math.max(refunded, Number(credit?.newapi_quota_added ?? 0)));
    }
    if (!Number.isSafeInteger(quota)) return;
    const cost = new Prisma.Decimal(quotaToCny(quota)).toDecimalPlaces(6, Prisma.Decimal.ROUND_UP);
    await prisma.modelPlatformProbe.updateMany({
        where: { id: probe.id, actual_cny: null },
        data: {
            ...(probe.protocol === 'images' &&
            rows.some(
                (row) => row.type === 5 && row.content?.includes('Image generation is not enabled for this group'),
            ) &&
            !rows.some((row) => row.type === 2)
                ? { state: 'skipped', reason: 'image_group_disabled' }
                : {}),
            actual_cny: cost,
            reservation_cny: 0,
            request_id: rows.find((row) => row.type === 2)?.request_id ?? probe.request_id,
        },
    });
}

export async function maintainProbes(now: Date) {
    const before = new Date(now.getTime() - MINUTE);
    await prisma.modelPlatformProbe.updateMany({
        where: { state: 'preparing', started_at: { lt: new Date(now.getTime() - PREPARATION_TIME) } },
        data: { state: 'skipped', reason: 'lease_interrupted', finished_at: now, actual_cny: 0, reservation_cny: 0 },
    });
    await prisma.modelPlatformProbe.updateMany({
        where: { state: 'sending', sent_at: { lt: new Date(now.getTime() - PROBE_TIMEOUT_MS - MINUTE) } },
        data: { state: 'unknown', reason: 'dispatch_interrupted', finished_at: now },
    });
    const keys = await prisma.modelQualityRoundKey.findMany({
        where: {
            config_id: null,
            deleted_at: null,
            probe: { finished_at: { lt: before } },
            OR: [{ last_cleanup_at: null }, { last_cleanup_at: { lt: before } }],
        },
        orderBy: { last_cleanup_at: { sort: 'asc', nulls: 'first' } },
        take: 10,
    });
    const claimed: ModelQualityRoundKey[] = [];
    for (const key of keys) {
        const marked = await prisma.modelQualityRoundKey.updateMany({
            where: { id: key.id, last_cleanup_at: key.last_cleanup_at, deleted_at: null },
            data: { last_cleanup_at: now },
        });
        if (marked.count) claimed.push(key);
    }
    if (claimed.length)
        await cleanupProbeLeases(claimed).catch(() => console.warn('[platform-probes] cleanup deferred'));
    const pending = await prisma.modelPlatformProbe.findMany({
        where: {
            actual_cny: null,
            finished_at: { lt: before },
            sent_at: { not: null },
            OR: [
                { last_reconcile_at: null },
                { finished_at: { gt: new Date(now.getTime() - 10 * MINUTE) }, last_reconcile_at: { lt: before } },
                { last_reconcile_at: { lt: new Date(now.getTime() - 30 * MINUTE) } },
            ],
        },
        include: { lease: true },
        orderBy: { last_reconcile_at: { sort: 'asc', nulls: 'first' } },
        take: 12,
    });
    for (const probe of pending) {
        const marked = await prisma.modelPlatformProbe.updateMany({
            where: { id: probe.id, actual_cny: null, last_reconcile_at: probe.last_reconcile_at },
            data: { last_reconcile_at: now },
        });
        if (marked.count)
            await settleProbe(probe).catch(() =>
                console.warn('[platform-probes] receipt unavailable', { id: probe.id }),
            );
    }
    await prisma.modelQualityRoundKey.deleteMany({
        where: {
            config_id: null,
            deleted_at: { not: null },
            probe: { actual_cny: { not: null }, finished_at: { lt: new Date(now.getTime() - 30 * DAY) } },
        },
    });
}
