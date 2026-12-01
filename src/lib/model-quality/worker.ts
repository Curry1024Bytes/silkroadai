import 'server-only';
import { randomUUID } from 'node:crypto';
import { Prisma, type ModelQualityCheck, type ModelQualityConfig, type ModelQualityRoundKey } from '@prisma/client';
import { prisma } from '@/lib/db';
import { queryLogs, type NewApiUsageLog } from '@/lib/newapi/client';
import { cnyToQuota, quotaToCny } from '@/lib/newapi/quota-units';
import { benchmarkFor, gradeBenchmark } from './benchmarks';
import { executeQualityProbe, modelQualityOrigin, QUALITY_PROBE_TIMEOUT_MS } from './protocol';
import { loadQualityMonitorAccount, qualityTarget, type QualityTarget } from './targets';
import { deleteRoundCredential, getRoundCredential } from './temporary-key';
import {
    QUALITY_WINDOW_MS,
    qualityCheckKinds,
    qualityWindow,
    qualityWorkerEnabled,
    type QualityCheckKind,
} from './types';

const POLL_MS = 15_000;
const RECONCILE_DELAY_MS = 60_000;
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const MAX_ANSWER_LENGTH = 65_536;
const BEIJING_OFFSET_MS = 8 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const RUNNING_DEADLINE_MS = QUALITY_PROBE_TIMEOUT_MS + 2 * 60_000;
const LOG_LATENESS_SECONDS = 15;
const LOG_PAGE_SIZE = 50;
const CLEANUP_RETRY_MS = 60_000;

type QueuedCheck = ModelQualityCheck & { config: ModelQualityConfig };
type MonitorAccount = NonNullable<Awaited<ReturnType<typeof loadQualityMonitorAccount>>>;
type Decision = Pick<
    Prisma.ModelQualityCheckUncheckedUpdateManyInput,
    'state' | 'reason' | 'answer' | 'frames' | 'response_id'
>;

function firstBeijingInstant(now: Date): Date {
    return new Date(Math.floor((now.getTime() + BEIJING_OFFSET_MS) / DAY_MS) * DAY_MS - BEIJING_OFFSET_MS);
}

async function enqueueCurrentWindow(window: Date) {
    const configs = await prisma.modelQualityConfig.findMany({ where: { enabled: true } });
    const data = configs.flatMap((config) => {
        if (config.protocol !== 'responses' && config.protocol !== 'messages') return [];
        return qualityCheckKinds(config.protocol).map((kind) => ({ config_id: config.id, scheduled_at: window, kind }));
    });
    if (data.length) await prisma.modelQualityCheck.createMany({ data, skipDuplicates: true });
}

async function skipQueued(checkId: string, reason: string) {
    await prisma.modelQualityCheck.updateMany({
        where: { id: checkId, state: 'queued' },
        data: { state: 'skipped', reason, finished_at: new Date() },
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
        // A config lock serializes its budget and the send/cleanup boundaries of every round.
        await tx.$queryRaw`SELECT id FROM model_quality_configs WHERE id = ${check.config_id}::uuid FOR UPDATE`;
        const config = await tx.modelQualityConfig.findUnique({ where: { id: check.config_id } });
        if (!config || config.updated_at.getTime() !== check.config.updated_at.getTime()) return null;
        const scope = { config_id: check.config_id, scheduled_at: check.scheduled_at };
        const round = await tx.modelQualityRoundKey.findUnique({ where: { config_id_scheduled_at: scope } });
        if (
            round &&
            (round.portal_user_id !== account.portalUserId ||
                round.newapi_user_id !== account.auth.userId ||
                round.newapi_group !== target.newapiGroup ||
                round.group_key !== target.groupKey ||
                round.model_slug !== target.modelSlug ||
                round.deleted_at ||
                round.last_cleanup_at ||
                round.expires_at <= now)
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
                        reservation_cny: { gt: 0 },
                        finished_at: { gte: tokenBusyUntil },
                    },
                ],
            },
            select: { id: true },
        });
        if (active) return null;

        const today = firstBeijingInstant(now);
        const totals = await tx.modelQualityCheck.aggregate({
            where: {
                config_id: check.config_id,
                OR: [
                    { started_at: { gte: today }, billed_at: { not: null } },
                    { billed_at: null, reservation_cny: { gt: 0 } },
                ],
            },
            _sum: { actual_cny: true, reservation_cny: true },
        });
        const budget = new Prisma.Decimal(totals._sum.actual_cny ?? 0).plus(totals._sum.reservation_cny ?? 0);
        if (budget.plus(config.reserve_per_check_cny).greaterThan(config.daily_budget_cny)) {
            await tx.modelQualityCheck.updateMany({
                where: { id: check.id, state: 'queued' },
                data: { state: 'skipped', reason: '当日检测额度不足', finished_at: now },
            });
            return null;
        }

        const quota = round?.quota ?? cnyToQuota(config.reserve_per_check_cny.mul(2).toNumber());
        if (!Number.isInteger(quota) || quota <= 0 || quota > 2_147_483_647) {
            await tx.modelQualityCheck.updateMany({
                where: { id: check.id, state: 'queued' },
                data: { state: 'skipped', reason: '本轮临时 Key 额度无效', finished_at: now },
            });
            return null;
        }

        const benchmark = benchmarkFor(kind, check.scheduled_at);
        const result = await tx.modelQualityCheck.updateMany({
            where: { id: check.id, state: 'queued' },
            data: {
                state: 'running',
                started_at: now,
                prompt: benchmark.prompt,
                expected: benchmark.expected,
                reservation_cny: config.reserve_per_check_cny,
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
                quota,
                expires_at: new Date(
                    check.scheduled_at.getTime() + QUALITY_WINDOW_MS + RUNNING_DEADLINE_MS + RECONCILE_DELAY_MS,
                ),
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
        return;
    }
    const account = await loadQualityMonitorAccount();
    if (!account) {
        await skipQueued(check.id, '巡检账号不可用');
        return;
    }

    const startedAt = new Date();
    if (qualityWindow(startedAt).getTime() !== check.scheduled_at.getTime()) return;
    const round = await claim(check, target, account, kind, startedAt);
    if (!round) return;

    const benchmark = benchmarkFor(kind, check.scheduled_at);
    let decision: Decision = { state: 'incomplete', reason: '临时 Key 未就绪' };
    let responseId: string | null = null;
    let mayHaveSent = false;
    try {
        const credential = await getRoundCredential(round, round.quota);
        const dispatchDeadline = startedAt.getTime() + RUNNING_DEADLINE_MS - QUALITY_PROBE_TIMEOUT_MS;
        if (
            !credential ||
            credential.newapiUserId !== round.newapi_user_id ||
            Date.now() >= dispatchDeadline ||
            !qualityWorkerEnabled()
        ) {
            return;
        }
        const bound = await prisma.modelQualityCheck.updateMany({
            where: { id: check.id, state: 'running', started_at: startedAt },
            data: { newapi_token_id: credential.newapiTokenId },
        });
        if (!bound.count) return;
        mayHaveSent = true;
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
                ...(!mayHaveSent && { reservation_cny: 0 }),
            },
        });
    }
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
            reservation_cny: { gt: 0 },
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
        WHERE lease.deleted_at IS NULL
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
            if (!round || round.deleted_at || (round.last_cleanup_at && round.last_cleanup_at >= before)) return null;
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

let timer: ReturnType<typeof setInterval> | null = null;
let busy = false;
let lastPruneAt = 0;

export async function runModelQualityWorker(now = new Date()): Promise<void> {
    if (busy) return;
    busy = true;
    try {
        const enabled = qualityWorkerEnabled();
        const origin = enabled ? modelQualityOrigin() : null;
        const window = qualityWindow(now);
        await prisma.modelQualityCheck.updateMany({
            where: { state: 'queued', ...(enabled && { scheduled_at: { lt: window } }) },
            data: { state: 'skipped', reason: enabled ? '检测窗口已结束' : '质量检测已停止', finished_at: now },
        });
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
                    reservation_cny: 0,
                },
            });
            lastPruneAt = now.getTime();
        }
        if (!origin) return;
        await enqueueCurrentWindow(window);
        const next = await prisma.modelQualityCheck.findFirst({
            where: { scheduled_at: window, state: 'queued' },
            orderBy: [{ scheduled_at: 'asc' }, { id: 'asc' }],
            include: { config: true },
        });
        if (next) await runCheck(next, origin);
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
