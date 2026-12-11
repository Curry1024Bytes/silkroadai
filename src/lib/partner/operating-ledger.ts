import 'server-only';

import { Prisma, type PartnerRequest } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import type { NewApiUsageLog } from '@/lib/newapi/client';
import { QUOTA_PER_USD, USD_TO_CNY_RATE } from '@/lib/newapi/quota-units';
import { PartnerPricingError } from './errors';
import type { PartnerModelPriceQuote } from './model-pricing';

const ZERO = new Prisma.Decimal(0);
const money = (value: Prisma.Decimal) => value.toDecimalPlaces(8);
const MIN_RESERVATION = new Prisma.Decimal('0.00000001');
const QUOTA_PER_CNY = money(new Prisma.Decimal(QUOTA_PER_USD).div(USD_TO_CNY_RATE));

export async function reservePartnerRequest(args: {
    tenantId: string;
    userId: string;
    userLabel: string;
    newapiUserId: number;
    newapiUsername: string;
    newapiTokenId: number;
    newapiTokenName: string;
    originalNewapiTokenId: number;
    billingGroup: string;
    ownerCall: boolean;
    priceRevision: number;
    quote: PartnerModelPriceQuote;
    estimateCny: number;
}) {
    const { quote } = args;
    const reservation = new Prisma.Decimal(args.estimateCny).toDecimalPlaces(8, Prisma.Decimal.ROUND_UP);
    const reservedCny = Prisma.Decimal.max(MIN_RESERVATION, reservation);
    return prisma.$transaction(async (tx) => {
        const updated = await tx.$executeRaw`
            UPDATE tenants
            SET partner_reserved_cny = partner_reserved_cny + ${reservedCny}
            WHERE id = ${args.tenantId}::uuid
              AND status = 'active'
              AND price_revision = ${args.priceRevision}
              AND NOT partner_price_sync_pending
              AND prepaid_balance_cny - partner_reserved_cny >= ${reservedCny}
        `;
        if (updated !== 1) throw new PartnerPricingError('代理运营余额不足或代理站不可用。', 402);
        const unconfirmed = await tx.partnerRequest.findFirst({
            where: {
                newapi_user_id: args.newapiUserId,
                newapi_token_id: args.newapiTokenId,
                status: 'pending',
                newapi_request_id: null,
            },
            select: { id: true },
        });
        if (unconfirmed) throw new PartnerPricingError('同一模型的上一笔调用仍在等待上游确认。', 503);
        const row = await tx.partnerRequest.create({
            data: {
                tenant_id: args.tenantId,
                user_id: args.userId,
                user_label: args.userLabel,
                newapi_user_id: args.newapiUserId,
                newapi_username: args.newapiUsername,
                newapi_token_id: args.newapiTokenId,
                newapi_token_name: args.newapiTokenName,
                original_newapi_token_id: args.originalNewapiTokenId,
                billing_group: args.billingGroup,
                owner_call: args.ownerCall,
                group_key: quote.groupKey,
                model: quote.model,
                condition: quote.condition,
                wholesale_ratio: quote.wholesaleRatio,
                retail_ratio: quote.retailRatio,
                native_retail_ratio: quote.nativeRetailGroupRatio,
                ...(quote.conditionRates && {
                    condition_rate_snapshot: Object.fromEntries(
                        Object.entries(quote.conditionRates).map(([condition, rate]) => [condition, { ...rate }]),
                    ),
                }),
                quota_per_cny: QUOTA_PER_CNY,
                reserved_cny: reservedCny,
                next_check_at: new Date(Date.now() + 60_000),
            },
            select: { id: true },
        });
        return row.id;
    });
}

export async function recordPartnerUpstreamResponse(id: string, response: Response, submittedTask: boolean) {
    const requestId = response.headers.get('x-oneapi-request-id');
    const accepted = response.ok;
    if ((!requestId || requestId.length > 64) && !accepted) return;
    let taskId: string | null = null;
    if (accepted && submittedTask && response.headers.get('content-type')?.includes('application/json')) {
        const data = await response
            .clone()
            .json()
            .catch(() => null);
        const id = data?.task_id ?? data?.id ?? data?.data?.task_id ?? data?.data?.id;
        if (typeof id === 'string' && /^task_[A-Za-z0-9_-]{1,128}$/.test(id)) taskId = id;
    }
    return prisma.partnerRequest.updateMany({
        where: { id, status: 'pending' },
        data: {
            ...(requestId && requestId.length <= 64
                ? {
                      newapi_request_id: requestId,
                      status: accepted ? (submittedTask ? 'task' : 'accepted') : 'rejected',
                  }
                : {}),
            ...(taskId ? { task_id: taskId } : {}),
            next_check_at: new Date(Date.now() + 5_000),
        },
    });
}

export function partnerLogOther(log: NewApiUsageLog): Record<string, unknown> {
    try {
        const value = JSON.parse(log.other);
        return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch {
        return {};
    }
}

export function partnerLogMatches(row: PartnerRequest, log: NewApiUsageLog) {
    return (
        log.user_id === row.newapi_user_id &&
        log.token_id === row.newapi_token_id &&
        log.model_name === row.model &&
        log.group === row.billing_group &&
        Number.isSafeInteger(log.id) &&
        Number.isSafeInteger(log.quota) &&
        log.quota >= 0
    );
}

export function partnerTaskId(log: NewApiUsageLog): string | null {
    const id = partnerLogOther(log).task_id;
    return typeof id === 'string' && id.length > 0 && id.length <= 191 ? id : null;
}

const conditionRateSchema = z.object({
    wholesaleRatio: z.number().finite().positive(),
    retailRatio: z.number().finite().positive(),
    nativeRetailGroupRatio: z.number().finite().positive(),
});
const conditionSnapshotSchema = z.record(z.string(), conditionRateSchema);
const IMAGE_PRICE_CONDITION = /^[124]k$/;

// Synchronous image logs attest to their billed resolution directly. Only
// video task snapshots require a separate terminal settlement event.
function requiresTaskConditionSettlement(row: PartnerRequest): boolean {
    return row.condition_rate_snapshot != null && !IMAGE_PRICE_CONDITION.test(row.condition);
}

export function partnerTaskSettlement(log: NewApiUsageLog) {
    return partnerLogOther(log).llmroute_task_settlement;
}

export function partnerLogPriceMatches(row: PartnerRequest, log: NewApiUsageLog) {
    const other = partnerLogOther(log);
    if (IMAGE_PRICE_CONDITION.test(row.condition)) {
        return (
            other.llmroute_price_condition === row.condition &&
            Number(other.user_group_ratio ?? other.group_ratio) === Number(row.native_retail_ratio)
        );
    }
    if (row.condition_rate_snapshot != null) {
        return (
            other.llmroute_submitted_condition === row.condition &&
            Number(other.llmroute_submitted_group_ratio) === Number(row.native_retail_ratio)
        );
    }
    if (Number(other.user_group_ratio ?? other.group_ratio) !== Number(row.native_retail_ratio)) return false;
    if (!row.condition) return true;
    const facts = other.usage_facts;
    if (!facts || typeof facts !== 'object') return false;
    const { resolution, video_input: videoInput } = facts as Record<string, unknown>;
    return `${resolution}·${videoInput}` === row.condition;
}

function settlementRates(row: PartnerRequest, log: NewApiUsageLog) {
    if (!requiresTaskConditionSettlement(row)) return undefined;
    const other = partnerLogOther(log);
    const state = other.llmroute_task_settlement;
    if (state === 'review_required') throw new Error('Native task settlement requires verification');
    if (state !== 'settled') return undefined;
    const facts = other.usage_facts;
    if (!facts || typeof facts !== 'object') throw new Error('Native task settlement did not report its condition');
    const { resolution, video_input: videoInput } = facts as Record<string, unknown>;
    const snapshot = conditionSnapshotSchema.parse(row.condition_rate_snapshot);
    const rate = snapshot[`${resolution}·${videoInput}`];
    if (!rate || Number(other.group_ratio) !== rate.nativeRetailGroupRatio)
        throw new Error('Native task settlement price did not match the frozen condition');
    return rate;
}

export function partnerAmounts(
    row: PartnerRequest,
    quota: bigint,
    condition?: { wholesaleRatio: number; retailRatio: number },
) {
    const nativeCharge = new Prisma.Decimal(quota.toString()).div(row.quota_per_cny);
    return {
        wholesale: money(
            nativeCharge
                .mul(condition?.wholesaleRatio ?? row.wholesale_ratio)
                .div(condition?.retailRatio ?? row.retail_ratio),
        ),
        retail: row.owner_call ? ZERO : money(nativeCharge),
    };
}

export async function applyPartnerRequestLogs(args: {
    id: string;
    logs: NewApiUsageLog[];
    taskId: string | null;
    done: boolean;
    expectedQuota?: bigint;
}) {
    await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM partner_requests WHERE id = ${args.id}::uuid FOR UPDATE`;
        const row = await tx.partnerRequest.findUniqueOrThrow({ where: { id: args.id } });
        if (row.status === 'settled') return;
        let net = row.net_quota;
        let wholesale = row.wholesale_cny;
        let retail = row.retail_cny;
        const taskId = row.task_id ?? args.taskId;
        if (row.task_id && args.taskId && row.task_id !== args.taskId) throw new Error('Partner task identity changed');
        const seen = await tx.partnerRequestEvent.findMany({
            where: { newapi_log_id: { in: args.logs.map((log) => log.id) } },
            select: { newapi_log_id: true, request_id: true },
        });
        const seenIds = new Set(
            seen.map((event) => {
                if (event.request_id !== row.id)
                    throw new Error('Native log already belongs to another partner request');
                return event.newapi_log_id;
            }),
        );
        for (const log of args.logs) {
            if (seenIds.has(log.id) || (log.type !== 2 && log.type !== 6)) continue;
            const initial = log.request_id === row.newapi_request_id;
            if (!partnerLogMatches(row, log) || (!initial && (!taskId || partnerTaskId(log) !== taskId))) continue;
            if (initial && !partnerLogPriceMatches(row, log))
                throw new Error('Native log price or condition did not match the partner quote');
            const delta = BigInt(log.type === 6 ? -log.quota : log.quota);
            net += delta;
            if (net < 0n) throw new Error('Partner refund exceeds original charge');
            const condition = settlementRates(row, log);
            if (requiresTaskConditionSettlement(row) && !initial && net > 0n && !condition)
                throw new Error('Native task adjustment is missing its frozen condition');
            const next = partnerAmounts(row, net, condition);
            await tx.partnerRequestEvent.create({
                data: {
                    newapi_log_id: log.id,
                    request_id: row.id,
                    kind: log.type === 6 ? 'refund' : initial ? 'consume' : 'adjustment',
                    quota_delta: delta,
                    wholesale_cny: next.wholesale.minus(wholesale),
                    retail_cny: next.retail.minus(retail),
                    occurred_at: new Date(log.created_at * 1_000),
                },
            });
            seenIds.add(log.id);
            wholesale = next.wholesale;
            retail = next.retail;
        }
        const snapshotVerified =
            !requiresTaskConditionSettlement(row) ||
            net === 0n ||
            args.logs.some((log) => partnerTaskSettlement(log) === 'settled' && partnerLogMatches(row, log));
        const done = args.done && snapshotVerified && (args.expectedQuota === undefined || net === args.expectedQuota);
        const remaining = done
            ? ZERO
            : Prisma.Decimal.max(ZERO, row.reserved_cny.minus(wholesale.minus(row.wholesale_cny)));
        await tx.tenant.update({
            where: { id: row.tenant_id },
            data: {
                prepaid_balance_cny: { decrement: wholesale.minus(row.wholesale_cny) },
                partner_reserved_cny: { decrement: row.reserved_cny.minus(remaining) },
            },
        });
        await tx.partnerRequest.update({
            where: { id: row.id },
            data: {
                task_id: taskId,
                net_quota: net,
                wholesale_cny: wholesale,
                retail_cny: retail,
                reserved_cny: remaining,
                status: done ? 'settled' : taskId ? 'task' : row.status,
                next_check_at: done ? null : new Date(Date.now() + 60_000),
            },
        });
    });
}
