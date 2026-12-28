import 'server-only';
import { setTimeout as pause } from 'node:timers/promises';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { buildActualMargin, type ReviewCandidate } from '@/lib/billing/actual-margin';
import { loadMarginEvents, MarginSourceError } from '@/lib/billing/margin-source';
import { loadMarginCosts, loadProcurement, relayOwners } from '@/lib/billing/margin-ledger';
import {
    supplierConfigured,
    supplierReader,
    SupplierUnavailable,
    type SupplierInvoice,
} from '@/lib/billing/margin-supplier';

const dayMs = 86_400_000;
const leaseMs = 30 * 60_000;

// 09:00 Asia/Shanghai = 01:00 UTC. Keep the same cutoff on restarts and retries.
export function reviewWindow(now: Date, previous?: string) {
    const day = new Date(now.getTime() - 3_600_000).toISOString().slice(0, 10);
    const cutoff = Date.parse(day + 'T01:00:00Z');
    const since = previous ? Date.parse(previous + 'T01:00:00Z') : cutoff;
    return { day, start: Math.min(cutoff - 3 * dayMs, since) / 1000, end: cutoff / 1000 };
}

export async function saveSupplierInvoice(
    tx: Prisma.TransactionClient,
    { charge, task }: ReviewCandidate,
    invoice: SupplierInvoice,
) {
    const rows = await tx.upstreamMarginCost.findMany({
        where: {
            channel_id: charge.channelId,
            OR: charge.references.map(([reference_kind, reference_id]) => ({ reference_kind, reference_id })),
        },
    });
    const existing = rows[0];
    const verifiedAt = new Date();
    const data = {
        status: 'verified',
        amount: invoice.amount,
        currency: 'CNY',
        cny_per_unit: '1',
        evidence: invoice.supplierRef,
        supplier_ref: invoice.supplierRef,
        verified_at: verifiedAt,
        estimate_cny: charge.estimateCny ?? null,
    };
    if (!existing) {
        await tx.upstreamMarginCost.create({
            data: {
                ...data,
                channel_id: charge.channelId,
                reference_kind: 'task',
                reference_id: task.upstream_task_id!,
            },
        });
        return 'verified';
    }
    if (rows.length !== 1) return 'conflict';
    if (existing.status === 'estimated') {
        await tx.upstreamMarginCost.update({
            where: { id: existing.id, status: 'estimated' },
            data: {
                ...data,
                estimate_cny: existing.amount.times(existing.cny_per_unit),
            },
        });
        return 'verified';
    }
    if (existing.status !== 'verified' || (existing.supplier_ref && existing.supplier_ref !== invoice.supplierRef))
        return 'conflict';
    if (existing.amount.times(existing.cny_per_unit).equals(invoice.amount)) return 'matched';
    // Operator-entered evidence needs manual resolution. Only the original supplier can correct its own debit.
    if (!existing.supplier_ref) return 'conflict';
    const corrections = Array.isArray(existing.corrections) ? existing.corrections : [];
    await tx.upstreamMarginCost.update({
        where: { id: existing.id, amount: existing.amount },
        data: {
            amount: invoice.amount,
            verified_at: verifiedAt,
            corrections: [
                ...corrections,
                {
                    amount: existing.amount.toFixed(),
                    verifiedAt: existing.verified_at?.toISOString() ?? null,
                    correctedAt: verifiedAt.toISOString(),
                },
            ],
        },
    });
    return 'corrected';
}

async function reconcile(start: number, end: number, renew: () => Promise<void>) {
    const [users, owners, procurement] = await Promise.all([
        prisma.user.findMany({ where: { newapi_user_id: { not: null } }, select: { newapi_user_id: true } }),
        relayOwners(),
        loadProcurement(),
    ]);
    const ids = [...users, ...owners].flatMap((row) => (row.newapi_user_id == null ? [] : [row.newapi_user_id]));
    const candidates: ReviewCandidate[] = [];
    const counts = {
        verified: 0,
        matched: 0,
        corrected: 0,
        conflict: 0,
        unmatched: 0,
        failed: 0,
        unconfigured: 0,
        unlinked: 0,
        deferred: 0,
    };
    async function collect(from: number, until: number): Promise<void> {
        await renew();
        let batch;
        try {
            batch = await loadMarginEvents(ids, from, until, procurement.monitorIds, start);
        } catch (error) {
            if (!(error instanceof MarginSourceError) || error.reason !== 'range_too_large' || until - from <= 1)
                throw error;
            const mid = Math.floor((from + until) / 2);
            await collect(from, mid);
            await collect(mid, until);
            return;
        }
        const { events, tasks } = batch;
        const costs = await loadMarginCosts(events, tasks);
        buildActualMargin(
            events,
            tasks,
            costs,
            from,
            until,
            { activeModels: [], estimateCost: procurement.estimateCost },
            (_model, _channel, _group, charge, task) => {
                if (task?.supplier && task.upstream_task_id) candidates.push({ charge, task });
                else if (charge.status !== 'verified') {
                    if (
                        charge.netCny === '0' ||
                        charge.pendingReason === '结算待核' ||
                        charge.pendingReason === '编号匹配不唯一'
                    )
                        counts.deferred++;
                    else counts.unlinked++;
                }
            },
        );
    }
    // Include late invoices and corrections for seven more days of async tasks.
    await collect(start - 7 * 86400, end);
    const read = supplierReader();
    const failures = { kemei: 0, aigas: 0 };
    for (const candidate of candidates) {
        const supplier = candidate.task.supplier;
        if (!supplier) continue;
        if (!supplierConfigured(supplier)) {
            counts.unconfigured++;
            continue;
        }
        if (failures[supplier] >= 3) {
            counts.failed++;
            continue;
        }
        await renew();
        try {
            const invoice = await read(supplier, candidate);
            failures[supplier] = 0;
            if (!invoice) {
                counts.unmatched++;
                continue;
            }
            const result = await prisma.$transaction((tx) => saveSupplierInvoice(tx, candidate, invoice), {
                isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
            });
            counts[result]++;
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') counts.conflict++;
            else {
                counts.failed++;
                failures[supplier] = error instanceof SupplierUnavailable ? 3 : failures[supplier] + 1;
            }
        } finally {
            if (supplier === 'aigas') await pause(350);
        }
    }
    return { ...counts, kemei: supplierConfigured('kemei'), aigas: supplierConfigured('aigas') };
}

export async function runMarginReview(now = new Date()) {
    const { day } = reviewWindow(now);
    const job = await prisma.marginReviewRun.findUnique({ where: { day } });
    if (job) {
        const retry = job.status === 'failed' && job.attempts < 3;
        const stale = job.status === 'running' && now.getTime() - job.heartbeat_at.getTime() > leaseMs;
        if (!stale && (!retry || now.getTime() - job.heartbeat_at.getTime() < 15 * 60_000)) return;
        const lease = await prisma.marginReviewRun.updateMany({
            where: { day, started_at: job.started_at, heartbeat_at: job.heartbeat_at, status: job.status },
            data: {
                started_at: now,
                heartbeat_at: now,
                finished_at: null,
                status: 'running',
                result: Prisma.DbNull,
                attempts: { increment: 1 },
            },
        });
        if (!lease.count) return;
    } else {
        const created = await prisma.marginReviewRun.createMany({
            data: [{ day, started_at: now, heartbeat_at: now, status: 'running' }],
            skipDuplicates: true,
        });
        if (!created.count) return;
    }
    const where = { day, started_at: now, status: 'running' };
    let lastRenewal = Date.now();
    async function renew() {
        if (Date.now() - lastRenewal < leaseMs / 3) return;
        const lease = await prisma.marginReviewRun.updateMany({ where, data: { heartbeat_at: new Date() } });
        if (!lease.count) throw new Error('review_lease_expired');
        lastRenewal = Date.now();
    }
    try {
        const last = await prisma.marginReviewRun.findFirst({
            where: { day: { lt: day }, status: { in: ['done', 'partial'] } },
            orderBy: { day: 'desc' },
            select: { day: true },
        });
        const { start, end } = reviewWindow(now, last?.day);
        const result = await reconcile(start, end, renew);
        const status = result.failed
            ? 'failed'
            : result.conflict || result.unconfigured || result.unmatched || result.unlinked || result.deferred
              ? 'partial'
              : 'done';
        await prisma.marginReviewRun.updateMany({
            where,
            data: { result, status, finished_at: new Date(), heartbeat_at: new Date() },
        });
    } catch {
        await prisma.marginReviewRun.updateMany({
            where,
            data: { status: 'failed', finished_at: new Date(), heartbeat_at: new Date() },
        });
    }
}

let timer: ReturnType<typeof setInterval> | undefined;
let running = false;
export function startMarginReviewScheduler() {
    if (timer || process.env.NODE_ENV !== 'production' || !process.env.NEWAPI_MARGIN_DATABASE_URL) return;
    async function tick() {
        if (running) return;
        running = true;
        try {
            await runMarginReview();
        } catch {
            console.warn('[margin-review] daily check deferred');
        } finally {
            running = false;
        }
    }
    timer = setInterval(() => void tick(), 60_000);
    timer.unref();
    void tick();
}
