import 'server-only';
import { randomUUID } from 'node:crypto';
import { Prisma, type ModelPlatformProbe } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { qualityWindow } from '@/lib/model-quality/types';
import { cnyToQuota, quotaToCny } from '@/lib/newapi/quota-units';
import { DAY, MINUTE, probeWindow, RETRY_DELAY, type ProbeTarget } from './plan';

const KEY = 'PLATFORM_PROBE_SETTINGS';
export const MAX_DAILY_CNY = 15;
export const MAX_ACTIVE = 4;
export const BATCH_SIZE = 28;
export const BATCH_DELAY = 3 * MINUTE;
export const PREPARATION_TIME = 6 * MINUTE;
export const probeSettingsSchema = z.strictObject({
    enabled: z.boolean(),
    accountId: z.uuid().nullable(),
    budget: z.number().int().min(1).max(MAX_DAILY_CNY),
});
export type ProbeSettings = z.infer<typeof probeSettingsSchema>;
type DB = Prisma.TransactionClient;

export async function readProbeSettings(db: DB = prisma): Promise<ProbeSettings> {
    const row = await db.systemConfig.findUnique({ where: { key: KEY }, select: { value: true } });
    if (row) {
        try {
            return probeSettingsSchema.parse(JSON.parse(row.value));
        } catch {
            /* Fail closed on malformed settings. */
        }
    }
    return { enabled: false, accountId: null, budget: MAX_DAILY_CNY };
}

async function lock(tx: DB) {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('portal.platform-probe.budget'))`;
}
export async function saveProbeSettings(settings: ProbeSettings) {
    await prisma.$transaction(async (tx) => {
        await lock(tx);
        const value = JSON.stringify(probeSettingsSchema.parse(settings));
        await tx.systemConfig.upsert({
            where: { key: KEY },
            create: { key: KEY, group: 'model-quality', value },
            update: { value },
        });
    });
}

export async function probeSpend(now: Date, db: DB = prisma) {
    const start = qualityWindow(now, 1440);
    // Prior-day ambiguous sends still own their holds. One aggregate snapshot avoids a race with settlement.
    const [row] = await db.$queryRaw<
        { charged: Prisma.Decimal; held: Prisma.Decimal; pending: number; sent: number }[]
    >`
        SELECT COALESCE(SUM(actual_cny) FILTER (WHERE started_at >= ${start}),0) AS charged,
               COALESCE(SUM(reservation_cny) FILTER (WHERE actual_cny IS NULL),0) AS held,
               COUNT(*) FILTER (WHERE actual_cny IS NULL)::int AS pending,
               COUNT(*) FILTER (WHERE started_at >= ${start} AND sent_at IS NOT NULL)::int AS sent
        FROM model_platform_probes WHERE started_at >= ${start} OR actual_cny IS NULL`;
    return { ...row, used: row.charged.plus(row.held) };
}

export type Candidate = { target: ProbeTarget; slot: Date; attempt: 0 | 1; dueAt: number };
type Recent = Pick<
    ModelPlatformProbe,
    'group_id' | 'model_id' | 'slot' | 'state' | 'attempt' | 'actual_cny' | 'finished_at' | 'started_at' | 'reason'
>;
export function nextProbe(target: ProbeTarget, now: Date, previous?: Recent): Candidate | null {
    const { slot, dueAt } = probeWindow(target, now);
    if (previous && (!previous.finished_at || previous.actual_cny === null)) return null;
    // A failure at 12:58 is still eligible for its one retry at 13:03. Never replay an old
    // failed sample after a long outage or push a fresh scheduled request behind a stale retry.
    if (
        previous?.state === 'failed' &&
        previous.reason !== 'http_400' &&
        previous.attempt === 0 &&
        previous.finished_at
    ) {
        const retryAt = previous.finished_at.getTime() + RETRY_DELAY;
        if (now.getTime() < retryAt) return null;
        if (
            previous.slot.getTime() === slot.getTime() ||
            (now.getTime() < dueAt && now.getTime() < retryAt + RETRY_DELAY)
        )
            return { target, slot: previous.slot, attempt: 1, dueAt: retryAt };
    }
    if (previous?.slot.getTime() === slot.getTime()) return null;
    if (previous && previous.started_at.getTime() + RETRY_DELAY > now.getTime()) return null;
    return now.getTime() >= dueAt ? { target, slot, attempt: 0, dueAt } : null;
}

export async function dueProbes(targets: ProbeTarget[], now: Date) {
    const recent = await prisma.$queryRaw<Recent[]>`
        SELECT DISTINCT ON (group_id,model_id)
            group_id,model_id,slot,state,attempt,actual_cny,finished_at,started_at,reason
        FROM model_platform_probes
        WHERE started_at >= ${new Date(now.getTime() - DAY)} OR actual_cny IS NULL
        ORDER BY group_id,model_id,started_at DESC`;
    const latest = new Map(recent.map((p) => [`${p.group_id}/${p.model_id}`, p]));
    return targets
        .flatMap((target) => nextProbe(target, now, latest.get(`${target.groupId}/${target.modelId}`)) ?? [])
        .sort((a, b) => b.attempt - a.attempt || a.dueAt - b.dueAt);
}

export async function reserveProbe(
    candidate: Candidate,
    owner: { portalUserId: string; auth: { userId: number } },
    now = new Date(),
) {
    const { target, slot, attempt } = candidate;
    return prisma.$transaction(async (tx) => {
        await lock(tx);
        const settings = await readProbeSettings(tx);
        if (!settings.enabled || settings.accountId !== owner.portalUserId) return null;
        const pair = { group_id: target.groupId, model_id: target.modelId };
        const previous = await tx.modelPlatformProbe.findFirst({ where: pair, orderBy: { started_at: 'desc' } });
        const due = nextProbe(target, now, previous ?? undefined);
        if (!due || due.slot.getTime() !== slot.getTime() || due.attempt !== attempt) return null;
        if ((await tx.modelPlatformProbe.count({ where: { finished_at: null } })) >= BATCH_SIZE + MAX_ACTIVE)
            return null;
        const { used } = await probeSpend(now, tx);
        const quota = cnyToQuota(target.protocol === 'images' ? 0.5 : 0.05);
        if (!Number.isSafeInteger(quota) || quota <= 0) return null;
        const hold = new Prisma.Decimal(quotaToCny(quota)).toDecimalPlaces(6, Prisma.Decimal.ROUND_UP);
        if (!hold.gt(0) || used.plus(hold).gt(settings.budget)) return null;
        const id = randomUUID();
        return tx.modelQualityRoundKey.create({
            data: {
                id,
                scheduled_at: slot,
                portal_user_id: owner.portalUserId,
                newapi_user_id: owner.auth.userId,
                newapi_group: target.newapiGroup,
                group_key: target.groupKey,
                model_slug: target.modelSlug,
                token_name: `quality-round-${id.replaceAll('-', '')}`,
                quota,
                created_at: now,
                expires_at: new Date(now.getTime() + 10 * MINUTE),
                probe: {
                    create: {
                        ...pair,
                        group_key: target.groupKey,
                        model_slug: target.modelSlug,
                        slot,
                        protocol: target.protocol,
                        attempt,
                        state: 'preparing',
                        started_at: now,
                        reservation_cny: hold,
                    },
                },
            },
        });
    });
}

export async function markSending(id: string, accountId: string, tokenId: number, now: Date) {
    return prisma.$transaction(async (tx) => {
        await lock(tx);
        const settings = await readProbeSettings(tx);
        if (
            !settings.enabled ||
            settings.accountId !== accountId ||
            (await probeSpend(now, tx)).used.gt(settings.budget)
        )
            return false;
        if ((await tx.modelPlatformProbe.count({ where: { state: 'sending' } })) >= MAX_ACTIVE) return false;
        const result = await tx.modelPlatformProbe.updateMany({
            where: {
                id,
                state: 'preparing',
                started_at: {
                    gte: new Date(Math.max(now.getTime() - PREPARATION_TIME, qualityWindow(now, 1440).getTime())),
                },
                lease: { portal_user_id: accountId, newapi_token_id: tokenId, deleted_at: null, last_cleanup_at: null },
            },
            data: { state: 'sending', sent_at: now },
        });
        return result.count === 1;
    });
}
