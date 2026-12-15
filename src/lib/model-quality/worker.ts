import 'server-only';
import { randomUUID } from 'node:crypto';
import { Prisma, type ModelQualityCheck, type ModelQualityConfig, type ModelQualityRoundKey } from '@prisma/client';
import { prisma } from '@/lib/db';
import { queryLogs, type NewApiUsageLog } from '@/lib/newapi/client';
import { quotaToCny } from '@/lib/newapi/quota-units';
import { benchmarkFor, gradeBenchmark } from './benchmarks';
import { executeQualityProbe, modelQualityOrigin, QUALITY_PROBE_TIMEOUT_MS } from './protocol';
import { findQualityMonitorAccount, qualityTarget, type QualityTarget } from './targets';
import { qualityWorkerEnabled, readQualityMonitorSettings } from './settings';
import { deleteRoundCredential, getRoundCredential } from './temporary-key';
import {
    QUALITY_INTERVAL_MINUTES,
    qualityCheckKinds,
    qualityIntervalSchema,
    qualityWindow,
    type QualityCheckKind,
} from './types';

const POLL_MS = 15_000;
const RECONCILE_DELAY_MS = 60_000;
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const MAX_ANSWER_LENGTH = 65_536;
const DAY_MS = 24 * 60 * 60_000;
const RUNNING_DEADLINE_MS = QUALITY_PROBE_TIMEOUT_MS + 2 * 60_000;
const ROUND_KEY_LIFETIME_MS = 30 * 60_000;
const LOG_LATENESS_SECONDS = 15;
const LOG_PAGE_SIZE = 50;
const CLEANUP_RETRY_MS = 60_000;
const DISPATCH_BATCH_SIZE = 16;

type QueuedCheck = ModelQualityCheck & { config: ModelQualityConfig };
type MonitorAccount = NonNullable<Awaited<ReturnType<typeof findQualityMonitorAccount>>>;
type Decision = Pick<
    Prisma.ModelQualityCheckUncheckedUpdateManyInput,
    'state' | 'reason' | 'answer' | 'frames' | 'response_id'
>;

export async function enqueueQualityWindow(configId: string, now = new Date()): Promise<Date | null> {
    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM model_quality_configs WHERE id = ${configId}::uuid FOR UPDATE`;
        const config = await tx.modelQualityConfig.findUnique({ where: { id: configId } });
        if (!config?.enabled || !qualityIntervalSchema.safeParse(config.interval_minutes).success) return null;
        if (config.protocol !== 'responses' && config.protocol !== 'messages') return null;

        const scheduled_at = qualityWindow(now, config.interval_minutes);
        const alreadyQueued = await tx.modelQualityCheck.findFirst({
            where: { config_id: configId, source: 'automatic', scheduled_at: { gte: scheduled_at } },
            select: { id: true },
        });
        if (alreadyQueued) return null;

        const result = await tx.modelQualityCheck.createMany({
            data: qualityCheckKinds(config.protocol).map((kind) => ({ config_id: configId, scheduled_at, kind })),
            skipDuplicates: true,
        });
        return result.count ? scheduled_at : null;
    });
}

export async function enqueueManualQualityRound(configId: string, now?: Date): Promise<Date | null> {
    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM model_quality_configs WHERE id = ${configId}::uuid FOR UPDATE`;
        const config = await tx.modelQualityConfig.findUnique({ where: { id: configId } });
        if (config?.protocol !== 'responses' && config?.protocol !== 'messages') return null;
        const scope = { config_id: configId, source: 'manual' };
        const active = await tx.modelQualityCheck.findFirst({
            where: { ...scope, state: { in: ['queued', 'running'] } },
            select: { id: true },
        });
        if (active) return null;

        // Round Keys and checks share the timestamp. Keep manual stamps distinct from
        // earlier manual rounds and from every possible automatic interval boundary.
        const latest = await tx.modelQualityCheck.findFirst({
            where: scope,
            orderBy: { scheduled_at: 'desc' },
            select: { scheduled_at: true },
        });
        let scheduledAt = new Date(Math.max((now ?? new Date()).getTime(), (latest?.scheduled_at.getTime() ?? 0) + 1));
        if (scheduledAt.getTime() === qualityWindow(scheduledAt, QUALITY_INTERVAL_MINUTES[0]).getTime())
            scheduledAt = new Date(scheduledAt.getTime() + 1);

        await tx.modelQualityCheck.createMany({
            data: qualityCheckKinds(config.protocol).map((kind) => ({ ...scope, scheduled_at: scheduledAt, kind })),
        });
        return scheduledAt;
    });
}

async function enqueueCurrentWindows(now: Date) {
    const configs = await prisma.modelQualityConfig.findMany({
        where: { enabled: true },
        select: {
            id: true,
            interval_minutes: true,
            checks: {
                where: { source: 'automatic' },
                orderBy: { scheduled_at: 'desc' },
                take: 1,
                select: { scheduled_at: true },
            },
        },
    });
    for (const config of configs) {
        const latest = config.checks[0]?.scheduled_at;
        if (!latest || latest < qualityWindow(now, config.interval_minutes)) await enqueueQualityWindow(config.id, now);
    }
}

function isCurrentWindow(check: QueuedCheck, now: Date): boolean {
    const start = qualityWindow(now, check.config.interval_minutes).getTime();
    // A previously accepted bucket can sit inside the new interval when the interval is lengthened.
    return check.scheduled_at.getTime() >= start && check.scheduled_at <= now;
}

function canFinishRound(round: ModelQualityRoundKey | null, now: Date): boolean {
    return (
        !!round &&
        !round.deleted_at &&
        !round.last_cleanup_at &&
        round.expires_at.getTime() - now.getTime() >= RUNNING_DEADLINE_MS
    );
}

async function skipQueued(checkId: string, reason: string, now = new Date()) {
    await prisma.modelQualityCheck.updateMany({
        where: { id: checkId, state: 'queued' },
        data: { state: 'skipped', reason, finished_at: now },
    });
}

async function claim(
    check: QueuedCheck,
    target: QualityTarget,
    account: MonitorAccount,
    kind: QualityCheckKind,
    now: Date,
): Promise<ModelQualityRoundKey | null> {
    return prisma.$transaction(async (tx) => {
        // A config lock serializes the send and cleanup boundaries of every round.
        await tx.$queryRaw`SELECT id FROM model_quality_configs WHERE id = ${check.config_id}::uuid FOR UPDATE`;
        const config = await tx.modelQualityConfig.findUnique({ where: { id: check.config_id } });
        if (!config || config.updated_at.getTime() !== check.config.updated_at.getTime()) return null;
        const scope = { config_id: check.config_id, scheduled_at: check.scheduled_at };
        const round = await tx.modelQualityRoundKey.findUnique({ where: { config_id_scheduled_at: scope } });
        if (check.source !== 'manual' && !isCurrentWindow({ ...check, config }, now) && !canFinishRound(round, now))
            return null;
        if (
            round &&
            (!canFinishRound(round, now) ||
                round.portal_user_id !== account.portalUserId ||
                round.newapi_user_id !== account.auth.userId ||
                round.newapi_group !== target.newapiGroup ||
                round.group_key !== target.groupKey ||
                round.model_slug !== target.modelSlug)
        ) {
            await tx.modelQualityCheck.updateMany({
                where: { id: check.id, state: 'queued' },
                data: { state: 'skipped', reason: '本轮临时 Key 已失效', finished_at: now },
            });
            return null;
        }
        const tokenBusyUntil = new Date(now.getTime() - (LOG_LATENESS_SECONDS + 2) * 1000);
        const active = await tx.modelQualityCheck.findFirst({
            where: {
                config_id: check.config_id,
                OR: [
                    { state: 'running' },
                    {
                        scheduled_at: check.scheduled_at,
                        newapi_token_id: { not: null },
                        finished_at: { gte: tokenBusyUntil },
                    },
                ],
            },
            select: { id: true },
        });
        if (active) return null;

        const benchmark = benchmarkFor(kind, check.scheduled_at);
        const result = await tx.modelQualityCheck.updateMany({
            where: { id: check.id, state: 'queued' },
            data: {
                state: 'running',
                started_at: now,
                prompt: benchmark.prompt,
                expected: benchmark.expected,
                newapi_user_id: account.auth.userId,
                newapi_group: target.newapiGroup,
            },
        });
        if (!result.count) return null;
        if (round) return round;
        const id = randomUUID();
        return tx.modelQualityRoundKey.create({
            data: {
                ...scope,
                id,
                portal_user_id: account.portalUserId,
                newapi_user_id: account.auth.userId,
                newapi_group: target.newapiGroup,
                group_key: target.groupKey,
                model_slug: target.modelSlug,
                token_name: `quality-round-${id.replaceAll('-', '')}`,
                quota: null,
                created_at: now,
                expires_at: new Date(now.getTime() + ROUND_KEY_LIFETIME_MS),
            },
        });
    });
}

const INCOMPLETE_REASONS: Record<string, string> = {
    request_interrupted: '请求未收到完整响应',
    unexpected_response: '接口未返回检测需要的事件流',
    upstream_error: '模型接口返回了错误事件',
    response_incomplete: '模型响应未正常完成',
    stream_interrupted: '事件流在结束前中断',
    no_answer: '完整响应中未取得可评分的内容',
};

async function runCheck(check: QueuedCheck, origin: string) {
    const target = await qualityTarget(check.config.group_id, check.config.model_id);
    const kind = check.kind as QualityCheckKind;
    if (!target || check.config.protocol !== target.protocol || !qualityCheckKinds(target.protocol).includes(kind)) {
        await skipQueued(check.id, '当前分组或模型已无法检测');
        return false;
    }
    const settings = await readQualityMonitorSettings();
    if (!qualityWorkerEnabled(settings)) return false;
    const account = await findQualityMonitorAccount(settings.accountId);
    if (!account) return false;

    const startedAt = new Date();
    const round = await claim(check, target, account, kind, startedAt);
    if (!round) return false;

    const benchmark = benchmarkFor(kind, check.scheduled_at);
    let decision: Decision = { state: 'incomplete', reason: '临时 Key 未就绪' };
    let responseId: string | null = null;
    try {
        const credential = await getRoundCredential(round);
        const dispatchDeadline = startedAt.getTime() + RUNNING_DEADLINE_MS - QUALITY_PROBE_TIMEOUT_MS;
        if (!credential || credential.newapiUserId !== round.newapi_user_id || Date.now() >= dispatchDeadline) {
            return true;
        }
        const bound = await prisma.modelQualityCheck.updateMany({
            where: { id: check.id, state: 'running', started_at: startedAt },
            data: { newapi_token_id: credential.newapiTokenId },
        });
        if (!bound.count) return true;
        const currentSettings = await readQualityMonitorSettings();
        if (
            !qualityWorkerEnabled(currentSettings) ||
            currentSettings.accountId !== round.portal_user_id ||
            Date.now() >= dispatchDeadline
        ) {
            // This check never reached inference, so it has no charge to reconcile.
            await prisma.modelQualityCheck.updateMany({
                where: { id: check.id, state: 'running', started_at: startedAt },
                data: { newapi_token_id: null },
            });
            decision = { state: 'incomplete', reason: '检测已停止或执行超时' };
            return true;
        }
        decision = { state: 'incomplete', reason: '检测未取得可评分的结果' };
        const outcome = await executeQualityProbe(
            { origin, key: credential.key, protocol: target.protocol, kind, model: target.modelSlug, benchmark },
            async ({ requestId, proxyRetried }) => {
                await prisma.modelQualityCheck.updateMany({
                    where: { id: check.id, state: 'running', started_at: startedAt },
                    data: { request_id: requestId, proxy_retried: proxyRetried },
                });
            },
        );
        responseId = outcome.responseId;
        if (outcome.state === 'incomplete') {
            const reason = INCOMPLETE_REASONS[outcome.reason] ?? '模型接口未返回成功响应';
            decision = { state: 'incomplete', reason };
        } else {
            const grade = await gradeBenchmark(kind, benchmark, outcome);
            // Animation PNGs contain the reproducible public artifact. Raw HTML stays out of the result.
            const answer =
                kind === 'animation' ? '' : kind === 'tool' ? JSON.stringify(outcome.toolCalls) : outcome.text;
            decision = {
                state: grade.passed ? 'passed' : 'anomaly',
                reason: grade.reason,
                answer: answer.slice(0, MAX_ANSWER_LENGTH),
                frames: grade.frames ?? [],
            };
        }
    } catch {
        console.warn('[model-quality] could not record or grade check', { id: check.id });
    } finally {
        const finishedAt = new Date();
        await prisma.modelQualityCheck.updateMany({
            where: { id: check.id, state: 'running', started_at: startedAt },
            data: {
                ...decision,
                response_id: responseId,
                finished_at: finishedAt,
                duration_ms: finishedAt.getTime() - startedAt.getTime(),
            },
        });
    }
    return true;
}

function matchesProbe(log: NewApiUsageLog, check: ModelQualityCheck) {
    return (
        log.user_id === check.newapi_user_id &&
        log.token_id === check.newapi_token_id &&
        log.group === check.newapi_group &&
        (log.type === 2 || log.type === 5 || log.type === 6) &&
        Number.isSafeInteger(log.id) &&
        Number.isSafeInteger(log.quota) &&
        log.quota >= 0 &&
        typeof log.request_id === 'string' &&
        log.request_id.length > 0
    );
}

async function attributedLogs(check: ModelQualityCheck): Promise<NewApiUsageLog[] | null> {
    if (
        !check.started_at ||
        !check.finished_at ||
        !check.newapi_user_id ||
        !check.newapi_token_id ||
        !check.newapi_group
    )
        return null;
    const ids = [...new Set([check.request_id, check.response_id].filter((id): id is string => id !== null))];
    if (!ids.length) return null;

    const scope = { user_id: check.newapi_user_id, token_id: check.newapi_token_id, page_size: LOG_PAGE_SIZE };
    const lookups = await Promise.all(ids.map((request_id) => queryLogs({ ...scope, request_id })));
    const exact = lookups
        .flatMap(({ items }) => items)
        .filter((log) => matchesProbe(log, check) && ids.includes(log.request_id));
    if (!exact.length || lookups.some(({ items }) => items.length >= LOG_PAGE_SIZE)) return null;
    if (!check.proxy_retried) return exact;

    // The proxy exposes the final attempt's request ID. Read the dedicated key's narrow time window to recover the first.
    const from = Math.floor(check.started_at.getTime() / 1000);
    const end = Math.ceil(check.finished_at.getTime() / 1000) + LOG_LATENESS_SECONDS;
    const overlapping = await prisma.modelQualityCheck.findFirst({
        where: {
            id: { not: check.id },
            newapi_user_id: check.newapi_user_id,
            newapi_token_id: check.newapi_token_id,
            started_at: { lt: new Date((end + 1) * 1000) },
            OR: [{ finished_at: { gte: new Date(from * 1000) } }, { finished_at: null }],
        },
        select: { id: true },
    });
    if (overlapping) return null;
    const { items } = await queryLogs({ ...scope, start_timestamp: from, end_timestamp: end });
    if (items.length >= LOG_PAGE_SIZE) return null;
    const bounded = items.filter((log) => matchesProbe(log, check) && log.created_at >= from && log.created_at <= end);
    if (new Set(bounded.map((log) => log.request_id)).size !== 2) return null;
    if (!exact.every((log) => bounded.some((entry) => entry.request_id === log.request_id))) return null;
    return [...exact, ...bounded];
}

async function settledCost(check: ModelQualityCheck) {
    const logs = await attributedLogs(check);
    if (!logs) return null;
    const rows = [...new Map(logs.map((log) => [log.id, log])).values()];
    const consumptions = rows.filter((log) => log.type === 2);
    if (check.state === 'passed' || check.state === 'anomaly') {
        // Error-channel rows can be visible before the final consumption row is persisted.
        if (!consumptions.length) return null;
    }
    let quota = 0;
    // Native Portal stream refunds are written to RechargeLog rather than necessarily appearing as new-api type 6.
    // Reconcile gross consumption first and subtract only a matching recorded credit per request.
    for (const requestId of new Set(consumptions.map((log) => log.request_id))) {
        const charged = consumptions
            .filter((log) => log.request_id === requestId)
            .reduce((sum, log) => sum + log.quota, 0);
        const nativeRefund = rows
            .filter((log) => log.type === 6 && log.request_id === requestId)
            .reduce((sum, log) => sum + log.quota, 0);
        const refund = await prisma.rechargeLog.findFirst({
            where: {
                newapi_user_id: check.newapi_user_id,
                source: 'refund',
                note: { startsWith: '[stream-fail]', endsWith: ` request_id=${requestId}` },
            },
            select: { newapi_quota_added: true },
        });
        // A refund can be represented in both ledgers. Only subtract it once.
        quota += Math.max(0, charged - Math.max(nativeRefund, Number(refund?.newapi_quota_added ?? 0)));
    }
    return new Prisma.Decimal(quotaToCny(Math.max(0, quota))).toDecimalPlaces(6, Prisma.Decimal.ROUND_UP);
}

async function reconcilePending(now: Date) {
    const before = new Date(now.getTime() - RECONCILE_DELAY_MS);
    const pending = await prisma.modelQualityCheck.findMany({
        where: {
            billed_at: null,
            finished_at: { lt: before },
            newapi_token_id: { not: null },
            OR: [{ last_reconcile_at: null }, { last_reconcile_at: { lt: before } }],
        },
        orderBy: [{ last_reconcile_at: { sort: 'asc', nulls: 'first' } }, { finished_at: 'asc' }],
        take: 4,
    });
    for (const check of pending) {
        const marked = await prisma.modelQualityCheck.updateMany({
            where: { id: check.id, billed_at: null, last_reconcile_at: check.last_reconcile_at },
            data: { last_reconcile_at: now },
        });
        if (!marked.count) continue;
        try {
            const actual = await settledCost(check);
            if (actual === null) continue;
            await prisma.modelQualityCheck.updateMany({
                where: { id: check.id, billed_at: null },
                data: { billed_at: new Date(), actual_cny: actual, reservation_cny: 0 },
            });
        } catch {
            console.warn('[model-quality] could not reconcile check', { id: check.id });
        }
    }
}

async function cleanupRoundKeys(now: Date) {
    // Claude's pre-response refund handler looks up the Portal token mirror shortly after a failure.
    const before = new Date(now.getTime() - CLEANUP_RETRY_MS);
    const candidates = await prisma.$queryRaw<Pick<ModelQualityRoundKey, 'id' | 'config_id'>[]>`
        SELECT lease.id, lease.config_id
        FROM model_quality_round_keys lease
        WHERE lease.config_id IS NOT NULL AND lease.deleted_at IS NULL
          AND (lease.last_cleanup_at IS NULL OR lease.last_cleanup_at < ${before})
          AND NOT EXISTS (
              SELECT 1 FROM model_quality_checks check_row
              WHERE check_row.config_id = lease.config_id
                AND check_row.scheduled_at = lease.scheduled_at
                AND (check_row.state IN ('queued', 'running')
                     OR (check_row.started_at IS NOT NULL AND check_row.finished_at >= ${before}))
          )
        ORDER BY lease.last_cleanup_at NULLS FIRST, lease.scheduled_at
        LIMIT 8
    `;
    for (const candidate of candidates) {
        const cleanup = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM model_quality_configs WHERE id = ${candidate.config_id}::uuid FOR UPDATE`;
            const round = await tx.modelQualityRoundKey.findUnique({ where: { id: candidate.id } });
            if (
                !round ||
                !round.config_id ||
                round.deleted_at ||
                (round.last_cleanup_at && round.last_cleanup_at >= before)
            )
                return null;
            const ongoing = await tx.modelQualityCheck.findFirst({
                where: {
                    config_id: round.config_id,
                    scheduled_at: round.scheduled_at,
                    OR: [
                        { state: { in: ['queued', 'running'] } },
                        { finished_at: { gte: before }, started_at: { not: null } },
                    ],
                },
                select: { id: true },
            });
            if (ongoing) return null;
            return tx.modelQualityRoundKey.update({ where: { id: round.id }, data: { last_cleanup_at: now } });
        });
        if (!cleanup) continue;
        try {
            await deleteRoundCredential(cleanup);
        } catch {
            console.warn('[model-quality] could not clean up temporary Key', { id: candidate.id });
        }
    }
}

export async function dispatchManualQualityRound(configId: string, scheduledAt: Date): Promise<void> {
    const origin = modelQualityOrigin();
    if (!origin || scheduledAt.getTime() > Date.now()) return;
    const check = await prisma.modelQualityCheck.findFirst({
        where: { config_id: configId, scheduled_at: scheduledAt, source: 'manual', state: 'queued' },
        include: { config: true },
        orderBy: { id: 'asc' },
    });
    // The scheduler can race us or finish the second check. Both paths use the same claim lock.
    if (check) await runCheck(check, origin);
}

async function skipExpiredWindows(now: Date) {
    // All supported intervals divide a Beijing day. Rows scheduled since the shortest interval boundary
    // are always current, so expiry usually checks an empty result set.
    const candidates = await prisma.modelQualityCheck.findMany({
        where: {
            state: 'queued',
            source: 'automatic',
            scheduled_at: { lt: qualityWindow(now, QUALITY_INTERVAL_MINUTES[0]) },
        },
        include: { config: true },
    });
    for (const check of candidates) {
        if (isCurrentWindow(check, now)) continue;
        await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM model_quality_configs WHERE id = ${check.config_id}::uuid FOR UPDATE`;
            const config = await tx.modelQualityConfig.findUnique({ where: { id: check.config_id } });
            if (!config || isCurrentWindow({ ...check, config }, now)) return;
            const round = await tx.modelQualityRoundKey.findUnique({
                where: { config_id_scheduled_at: { config_id: check.config_id, scheduled_at: check.scheduled_at } },
            });
            // Let the other check finish a round already underway across a bucket boundary.
            if (canFinishRound(round, now)) return;
            await tx.modelQualityCheck.updateMany({
                where: { id: check.id, state: 'queued' },
                data: { state: 'skipped', reason: '检测窗口已结束', finished_at: now },
            });
        });
    }
}

let timer: ReturnType<typeof setInterval> | null = null;
let busy = false;
let lastPruneAt = 0;

export async function runModelQualityWorker(now = new Date()): Promise<void> {
    if (busy) return;
    busy = true;
    try {
        const settings = await readQualityMonitorSettings();
        const enabled = qualityWorkerEnabled(settings);
        const origin = enabled ? modelQualityOrigin() : null;
        if (enabled) await skipExpiredWindows(now);
        else {
            await prisma.modelQualityCheck.updateMany({
                where: { state: 'queued' },
                data: { state: 'skipped', reason: '质量检测已停止', finished_at: now },
            });
        }
        await prisma.modelQualityCheck.updateMany({
            where: {
                state: 'running',
                started_at: { lt: new Date(now.getTime() - RUNNING_DEADLINE_MS) },
                newapi_token_id: null,
            },
            data: { state: 'incomplete', reason: '临时 Key 准备中断', finished_at: now, reservation_cny: 0 },
        });
        await prisma.modelQualityCheck.updateMany({
            where: {
                state: 'running',
                started_at: { lt: new Date(now.getTime() - RUNNING_DEADLINE_MS) },
                newapi_token_id: { not: null },
            },
            data: { state: 'incomplete', reason: '本轮执行已中断，等待费用对账', finished_at: now },
        });
        // Do cleanup before reconciliation so unsettled log receipts do not retain a usable key.
        await cleanupRoundKeys(now);
        await reconcilePending(now);
        if (now.getTime() - lastPruneAt >= DAY_MS) {
            await prisma.modelQualityCheck.deleteMany({
                where: {
                    scheduled_at: { lt: new Date(now.getTime() - RETENTION_MS) },
                    state: { in: ['passed', 'anomaly', 'incomplete', 'skipped'] },
                    OR: [{ billed_at: { not: null } }, { newapi_token_id: null, reservation_cny: 0 }],
                },
            });
            lastPruneAt = now.getTime();
        }
        if (!origin) return;
        if (!(await findQualityMonitorAccount(settings.accountId))) return;
        await enqueueCurrentWindows(now);
        const queued = await prisma.modelQualityCheck.findMany({
            where: {
                scheduled_at: { lte: now },
                state: 'queued',
                config: { checks: { none: { state: 'running' } } },
            },
            orderBy: [{ scheduled_at: 'asc' }, { id: 'asc' }],
            include: { config: true },
            take: DISPATCH_BATCH_SIZE,
        });
        for (const check of queued) {
            if (await runCheck(check, origin)) break;
        }
    } finally {
        busy = false;
    }
}

export function startModelQualityScheduler(): void {
    if (timer) return;
    const tick = () => {
        void runModelQualityWorker().catch(() => console.error('[model-quality] scheduled check failed'));
    };
    timer = setInterval(tick, POLL_MS);
}
