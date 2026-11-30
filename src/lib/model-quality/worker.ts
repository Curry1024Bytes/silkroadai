import 'server-only';
import { Prisma, type ModelQualityCheck, type ModelQualityConfig } from '@prisma/client';
import { prisma } from '@/lib/db';
import { queryLogs, type NewApiUsageLog } from '@/lib/newapi/client';
import { quotaToCny } from '@/lib/newapi/quota-units';
import { benchmarkFor, gradeBenchmark } from './benchmarks';
import { executeQualityProbe, modelQualityOrigin, QUALITY_PROBE_TIMEOUT_MS } from './protocol';
import { loadQualityCredential, qualityTarget, type QualityTarget } from './targets';
import {
    qualityCheckKinds,
    qualityMonitorUserId,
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

type QueuedCheck = ModelQualityCheck & { config: ModelQualityConfig };
type Credential = NonNullable<Awaited<ReturnType<typeof loadQualityCredential>>>;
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
    credential: Credential,
    kind: QualityCheckKind,
    now: Date,
) {
    return prisma.$transaction(async (tx) => {
        // Serialize spend reservations even if a second scheduler is accidentally started.
        // Lock the token first to keep retries on shared keys attributable to one running check.
        const tokens = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM newapi_tokens WHERE id = ${check.config.token_id}::uuid AND status = 'active' FOR UPDATE
        `;
        if (!tokens.length) return false;
        await tx.$queryRaw`SELECT id FROM model_quality_configs WHERE id = ${check.config_id}::uuid FOR UPDATE`;
        const config = await tx.modelQualityConfig.findUnique({ where: { id: check.config_id } });
        if (!config || config.updated_at.getTime() !== check.config.updated_at.getTime()) return false;
        const tokenBusyUntil = new Date(now.getTime() - (LOG_LATENESS_SECONDS + 2) * 1000);
        const active = await tx.modelQualityCheck.findFirst({
            where: {
                newapi_user_id: credential.newapiUserId,
                newapi_token_id: credential.newapiTokenId,
                OR: [{ state: 'running' }, { reservation_cny: { gt: 0 }, finished_at: { gte: tokenBusyUntil } }],
            },
            select: { id: true },
        });
        if (active) return false;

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
            return false;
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
                newapi_user_id: credential.newapiUserId,
                newapi_token_id: credential.newapiTokenId,
                newapi_group: target.newapiGroup,
            },
        });
        return result.count === 1;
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
    const credential = await loadQualityCredential(target, check.config.token_id);
    if (!credential) {
        await skipQueued(check.id, '巡检专用 Key 不可用');
        return;
    }

    const startedAt = new Date();
    if (qualityWindow(startedAt).getTime() !== check.scheduled_at.getTime()) return;
    if (!(await claim(check, target, credential, kind, startedAt))) return;

    const benchmark = benchmarkFor(kind, check.scheduled_at);
    let decision: Decision = { state: 'incomplete', reason: '检测未取得可评分的结果' };
    let responseId: string | null = null;
    try {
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
    }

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

async function settledCost(check: ModelQualityCheck, monitorUserId: string) {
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
                user_id: monitorUserId,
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

async function reconcilePending(now: Date, monitorUserId: string) {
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
            const actual = await settledCost(check, monitorUserId);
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

let timer: ReturnType<typeof setInterval> | null = null;
let busy = false;
let lastPruneAt = 0;

export async function runModelQualityWorker(now = new Date()): Promise<void> {
    if (!qualityWorkerEnabled() || busy) return;
    const origin = modelQualityOrigin();
    const monitorUserId = qualityMonitorUserId();
    if (!origin || !monitorUserId) return;
    busy = true;
    try {
        const window = qualityWindow(now);
        await prisma.modelQualityCheck.updateMany({
            where: { state: 'queued', scheduled_at: { lt: window } },
            data: { state: 'skipped', reason: '检测窗口已结束', finished_at: now },
        });
        await prisma.modelQualityCheck.updateMany({
            where: { state: 'running', started_at: { lt: new Date(now.getTime() - RUNNING_DEADLINE_MS) } },
            data: { state: 'incomplete', reason: '本轮执行已中断，等待费用对账', finished_at: now },
        });
        await enqueueCurrentWindow(window);
        await reconcilePending(now, monitorUserId);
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
    if (timer || !qualityWorkerEnabled()) return;
    const tick = () => {
        void runModelQualityWorker().catch(() => console.error('[model-quality] scheduled check failed'));
    };
    timer = setInterval(tick, POLL_MS);
}
