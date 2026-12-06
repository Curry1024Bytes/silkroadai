import 'server-only';

import type { PartnerRequest } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getTaskBillingRecord, queryLogs, type NewApiUsageLog } from '@/lib/newapi/client';
import {
    applyPartnerRequestLogs,
    partnerLogMatches,
    partnerLogOther,
    partnerLogPriceMatches,
    partnerTaskId,
    partnerTaskSettlement,
} from './operating-ledger';

const PAGE_SIZE = 100;
const MAX_PAGES = 30;
const NEXT_CHECK_MS = 60_000;
const REJECTED_LOG_WAIT_MS = 120_000;
const TASK_BILLING_LOG_WAIT_MS = 15_000;

async function findTaskLogs(row: PartnerRequest, taskId: string) {
    const logs: NewApiUsageLog[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
        const result = await queryLogs({
            username: row.newapi_username,
            token_id: row.newapi_token_id,
            token_name: row.newapi_token_name ?? undefined,
            start_timestamp: Math.floor(row.created_at.getTime() / 1_000) - 60,
            page,
            page_size: PAGE_SIZE,
        });
        logs.push(...result.items.filter((log) => partnerLogMatches(row, log) && partnerTaskId(log) === taskId));
        if (page * PAGE_SIZE >= result.total) return logs;
    }
    throw new Error('Partner task log scan exceeded the page limit');
}

async function recoverMissingRequestId(row: PartnerRequest) {
    if (!row.newapi_token_name) return;
    const { items, total } = await queryLogs({
        username: row.newapi_username,
        token_name: row.newapi_token_name,
        type: 2,
        start_timestamp: Math.floor(row.created_at.getTime() / 1_000) - 5,
        page_size: PAGE_SIZE,
    });
    if (total > PAGE_SIZE) throw new Error('Partner recovery log scan exceeded the page limit');
    const candidates = items.filter(
        (log) =>
            partnerLogMatches(row, log) &&
            log.token_name === row.newapi_token_name &&
            log.request_id &&
            log.request_id.length <= 64 &&
            partnerLogPriceMatches(row, log) &&
            (!row.task_id || partnerTaskId(log) === row.task_id),
    );
    if (!candidates.length) return;
    const known = await prisma.partnerRequest.findMany({
        where: { newapi_request_id: { in: candidates.map((log) => log.request_id) } },
        select: { newapi_request_id: true },
    });
    const knownIds = new Set(known.map((request) => request.newapi_request_id));
    const unmatched = candidates.filter((log) => !knownIds.has(log.request_id));
    if (unmatched.length > 1) throw new Error('Multiple native logs could belong to the unconfirmed partner request');
    const [log] = unmatched;
    if (!log) return;
    const taskId = partnerTaskId(log);
    await prisma.partnerRequest.updateMany({
        where: { id: row.id, status: 'pending', newapi_request_id: null },
        data: { newapi_request_id: log.request_id, status: taskId ? 'task' : 'accepted', task_id: taskId },
    });
}

export async function reconcilePartnerRequest(id: string) {
    let row = await prisma.partnerRequest.findUnique({ where: { id } });
    if (!row || row.status === 'settled') return;
    if (!row.newapi_request_id) {
        await recoverMissingRequestId(row);
        row = await prisma.partnerRequest.findUniqueOrThrow({ where: { id } });
        if (!row.newapi_request_id) throw new Error('Partner request is awaiting confirmation from new-api');
    }

    const { items, total } = await queryLogs({ request_id: row.newapi_request_id, page_size: PAGE_SIZE });
    if (total > PAGE_SIZE) throw new Error('Native request ID matched too many logs');
    const initial = items.filter((log) => log.type === 2 && log.request_id === row.newapi_request_id);
    if (initial.some((log) => !partnerLogMatches(row, log)))
        throw new Error('Native consume log did not match the partner request');
    const taskIds = new Set(initial.map(partnerTaskId).filter((task): task is string => Boolean(task)));
    if (row.task_id) taskIds.add(row.task_id);
    if (taskIds.size > 1) throw new Error('Native request matched multiple task IDs');
    const [taskId] = taskIds;
    if (!taskId) {
        const isTask = row.status === 'task' || initial.some((log) => partnerLogOther(log).is_task === true);
        const rejected = row.status === 'rejected' && Date.now() - row.created_at.getTime() >= REJECTED_LOG_WAIT_MS;
        await applyPartnerRequestLogs({
            id,
            logs: initial,
            taskId: null,
            done: !isTask && (initial.length > 0 || rejected),
        });
        return;
    }
    const tasks = await getTaskBillingRecord(taskId);
    if (
        tasks.length > 1 ||
        tasks.some((task) => task.user_id !== row.newapi_user_id || task.group !== row.billing_group)
    )
        throw new Error('Native task did not match the partner request');
    const task = tasks[0];
    const logs = await findTaskLogs(row, taskId);
    const unique = [...new Map([...initial, ...logs].map((log) => [log.id, log])).values()].sort((a, b) => a.id - b.id);
    // new-api publishes terminal status before it adjusts the balance and emits the billing log.
    const hasFinalEvent = unique.some(
        (log) =>
            log.request_id !== row.newapi_request_id &&
            (log.type === 2 || log.type === 6) &&
            partnerTaskId(log) === taskId,
    );
    const verifiedTaskSettlement =
        row.condition_rate_snapshot == null || unique.some((log) => partnerTaskSettlement(log) === 'settled');
    const terminal =
        task &&
        ((task.status === 'FAILURE' && task.quota === 0) ||
            (task.status === 'SUCCESS' &&
                verifiedTaskSettlement &&
                (hasFinalEvent ||
                    (task.finish_time > 0 && Date.now() - task.finish_time * 1_000 >= TASK_BILLING_LOG_WAIT_MS))));
    await applyPartnerRequestLogs({
        id,
        logs: unique,
        taskId,
        done: Boolean(terminal && initial.length > 0),
        expectedQuota: terminal ? BigInt(task.quota) : undefined,
    });
}

export async function reconcilePartnerRequests() {
    const rows = await prisma.partnerRequest.findMany({
        where: { next_check_at: { lte: new Date() } },
        orderBy: { next_check_at: 'asc' },
        select: { id: true },
        take: 100,
    });
    for (const row of rows) {
        try {
            await reconcilePartnerRequest(row.id);
        } catch (error) {
            console.warn('[partner-ledger] 对账待重试', { id: row.id, message: (error as Error).message });
            await prisma.partnerRequest.updateMany({
                where: { id: row.id, status: { not: 'settled' } },
                data: { next_check_at: new Date(Date.now() + NEXT_CHECK_MS) },
            });
        }
    }
}
