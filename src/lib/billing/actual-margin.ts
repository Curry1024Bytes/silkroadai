import { Prisma } from '@prisma/client';
import { QUOTA_PER_USD, USD_TO_CNY_RATE } from '@/lib/newapi/quota-units';

export type ReferenceKind = 'task' | 'upstream' | 'request';
export interface MarginEvent {
    id: string;
    user_id: string;
    created_at: string;
    type: string;
    channel_id: string | null;
    channel_name: string | null;
    group_name: string | null;
    model_name: string | null;
    quota: string | null;
    request_id: string | null;
    upstream_request_id: string | null;
    task_id: string | null;
    is_task: boolean;
    prompt_tokens?: number | string;
    completion_tokens?: number | string;
    billing?: Record<string, unknown>;
}
export interface MarginTask {
    task_id: string;
    user_id: string;
    channel_id: string;
    submit_time: string | null;
    finish_time: string | null;
    first_charge_at: string | null;
    last_charge_at: string | null;
    status: string | null;
    upstream_task_id: string | null;
    supplier?: 'kemei' | 'aigas' | null;
    lifecycle_loaded?: boolean;
    origin_model?: string | null;
    upstream_model?: string | null;
    delivered_model?: string | null;
    final_tokens?: string | null;
    final_resolution?: string | null;
    final_seconds?: string | null;
    resolution?: string | null;
    video_input?: string | null;
    seconds?: string | null;
    calls?: string | null;
}
export interface MarginCost {
    channel_id: number;
    reference_kind: string;
    reference_id: string;
    amount: Prisma.Decimal | string;
    estimate_cny?: Prisma.Decimal | string | null;
    verified_at?: Date | null;
    cny_per_unit: Prisma.Decimal | string;
    status: string;
}
export interface ActiveMarginModel {
    model: string;
    name: string;
}
export interface MarginTotals {
    calls: number;
    netCny: string;
    verifiedCalls: number;
    verifiedNetCny: string;
    verifiedCostCny: string | null;
    profitCny: string | null;
    marginPct: string | null;
    pendingCalls: number;
    pendingNetCny: string;
    estimatedCalls: number;
    estimatedCostCny: string | null;
    estimatedProfitCny: string | null;
    combinedProfitCny: string | null;
    combinedCostCny: string | null;
    combinedMarginPct: string | null;
}
export interface MarginChannel extends MarginTotals {
    id: number;
    name: string;
    group: string;
    groupName?: string;
    groupDescription?: string;
}
export interface MarginModel extends MarginTotals {
    model: string;
    name: string;
    channels: MarginChannel[];
}
export interface ActualMarginReport {
    summary: MarginTotals;
    models: MarginModel[];
}
export interface MarginChargeDetail {
    id: string;
    eventIds: string[];
    userId: string;
    time: number;
    model: string;
    channelId: number;
    channelName: string;
    group: string;
    references: Reference[];
    netCny: string;
    costCny: string | null;
    status: 'verified' | 'estimated' | 'pending';
    estimateCny?: string | null;
    costDeltaCny?: string | null;
    roundingOnly?: boolean;
    verifiedAt?: string | null;
    pendingReason?: string;
}

export type ProcurementEstimate = { amount: string } | { reason: string };
export type EstimateCost = (event: MarginEvent, task?: MarginTask) => ProcurementEstimate;

export interface ReviewCandidate {
    task: MarginTask;
    charge: MarginChargeDetail;
}

type ModelLabels = {
    activeModels: ActiveMarginModel[];
    estimateCost?: EstimateCost;
    includeInReport?: (userId: string) => boolean;
    modelKey?: (name: string, group: string) => string;
    groupPresentation?: (
        group: string,
        channel: number,
    ) => Pick<MarginChannel, 'group' | 'groupName' | 'groupDescription'>;
};

type Reference = [ReferenceKind, string];
export function costReferenceKey(channel: number, kind: string, id: string) {
    return JSON.stringify([channel, kind, id]);
}

interface Charge {
    id: string;
    eventIds: string[];
    userId: string;
    time: number;
    channel: number;
    channelName: string;
    group: string;
    model: string;
    quota: bigint;
    hasDebit: boolean;
    hasRefund: boolean;
    debit?: MarginEvent;
    taskRecord?: MarginTask;
    hasFailure: boolean;
    task: boolean;
    settledInPeriod: boolean;
    references: Reference[];
}

function taskKey(user: string, channel: string | null, task: string) {
    return JSON.stringify([String(user), String(channel), task]);
}

function accumulateCharges(events: MarginEvent[], tasks: MarginTask[], start: number, end: number) {
    const byTask = new Map(tasks.map((task) => [taskKey(task.user_id, task.channel_id, task.task_id), task]));
    const charges = new Map<string, Charge>();
    for (const row of events) {
        const channel = Number(row.channel_id) || 0;
        const type = Number(row.type);
        const id = row.task_id?.trim();
        const requestId = row.request_id?.trim();
        const upstreamId = row.upstream_request_id?.trim();
        const task = id ? byTask.get(taskKey(row.user_id, row.channel_id, id)) : undefined;
        const asyncTask = Boolean(id || row.is_task);
        const identity = id
            ? ['task', id]
            : requestId
              ? ['request', requestId]
              : upstreamId
                ? ['upstream', upstreamId]
                : ['log', row.id];
        const key = JSON.stringify([row.user_id, channel, ...identity]);
        let charge = charges.get(key);
        if (!charge) {
            const submitted = Number(task?.submit_time);
            const finished = Number(task?.finish_time);
            const terminal = submitted > 0 && (task?.status === 'SUCCESS' || task?.status === 'FAILURE');
            const settledAt = Math.max(finished, Number(task?.last_charge_at));
            if (task?.lifecycle_loaded && terminal && finished >= submitted && (settledAt < start || settledAt >= end))
                continue;
            const settledInPeriod =
                !asyncTask ||
                Boolean(
                    task &&
                    terminal &&
                    (task.lifecycle_loaded || submitted >= start) &&
                    submitted < end &&
                    finished >= submitted &&
                    finished < end &&
                    task.first_charge_at != null &&
                    (task.lifecycle_loaded || Number(task.first_charge_at) >= start) &&
                    task.last_charge_at != null &&
                    Number(task.last_charge_at) < end,
                );
            charge = {
                id: row.id,
                eventIds: [],
                userId: row.user_id,
                time: asyncTask && settledInPeriod ? settledAt : Number(row.created_at),
                taskRecord: task,
                channel,
                channelName: row.channel_name || (channel ? '#' + channel : '未归属渠道'),
                group: row.group_name || '未归属分组',
                model: row.model_name || '（未记录模型）',
                quota: BigInt(0),
                hasDebit: false,
                hasRefund: false,
                hasFailure: false,
                task: asyncTask,
                settledInPeriod,
                references: [],
            };
            charges.set(key, charge);
        }
        if (type === 2 || type === 6) charge.eventIds.push(row.id);
        charge.time = Math.max(charge.time, Number(row.created_at));
        // Submit/consume rows carry the model and group that the customer actually used.
        if (type === 2 && !charge.hasDebit) {
            charge.debit = row;
            charge.model = row.model_name || charge.model;
            charge.group = row.group_name || charge.group;
            charge.channelName = row.channel_name || charge.channelName;
        }
        if (type === 2 || type === 6) {
            const quota = BigInt(row.quota ?? '0');
            if (quota < BigInt(0)) throw new Error('Unexpected signed new-api quota');
            charge.quota += type === 2 ? quota : -quota;
        }
        charge.hasDebit ||= type === 2;
        charge.hasRefund ||= type === 6;
        charge.hasFailure ||= type === 5;
        const references: Reference[] = [];
        if (asyncTask) {
            if (task?.upstream_task_id) references.push(['task', task.upstream_task_id]);
            if (id) references.push(['task', id]);
        } else if (requestId) {
            references.push(['request', requestId]);
        }
        if (upstreamId) references.push(['upstream', upstreamId]);
        for (const [kind, ref] of references) {
            if (!charge.references.some(([existingKind, existingId]) => existingKind === kind && existingId === ref)) {
                charge.references.push([kind, ref]);
            }
        }
    }
    return [...charges.values()];
}

const decimal = (value: string | Prisma.Decimal) => new Prisma.Decimal(value);
const zero = () => decimal('0');

function empty() {
    return {
        calls: 0,
        quota: BigInt(0),
        verified: 0,
        verifiedQuota: BigInt(0),
        verifiedCost: zero(),
        estimated: 0,
        estimatedQuota: BigInt(0),
        estimatedCost: zero(),
        pending: 0,
        pendingQuota: BigInt(0),
    };
}

type Bucket = ReturnType<typeof empty>;

function add(bucket: Bucket, charge: Charge, cost: Pick<MarginCost, 'status' | 'amount' | 'cny_per_unit'> | undefined) {
    bucket.calls++;
    bucket.quota += charge.quota;
    if (cost?.status === 'verified') {
        bucket.verified++;
        bucket.verifiedQuota += charge.quota;
        bucket.verifiedCost = bucket.verifiedCost.plus(decimal(cost.amount).times(cost.cny_per_unit));
    } else if (cost?.status === 'estimated') {
        bucket.estimated++;
        bucket.estimatedQuota += charge.quota;
        bucket.estimatedCost = bucket.estimatedCost.plus(decimal(cost.amount).times(cost.cny_per_unit));
    } else {
        bucket.pending++;
        bucket.pendingQuota += charge.quota;
    }
}

function cny(quota: bigint) {
    return decimal(quota.toString()).times(USD_TO_CNY_RATE).dividedBy(QUOTA_PER_USD);
}

function totals(bucket: Bucket): MarginTotals {
    const verifiedNet = cny(bucket.verifiedQuota);
    const profit = verifiedNet.minus(bucket.verifiedCost);
    const combinedCost = bucket.verifiedCost.plus(bucket.estimatedCost);
    const combinedNet = cny(bucket.verifiedQuota + bucket.estimatedQuota);
    const combinedProfit = combinedNet.minus(combinedCost);
    const covered = bucket.verified + bucket.estimated;
    return {
        combinedCostCny: covered ? combinedCost.toFixed() : null,
        combinedProfitCny: covered ? combinedProfit.toFixed() : null,
        combinedMarginPct: combinedNet.gt(0) ? combinedProfit.times(100).div(combinedNet).toFixed(4) : null,
        calls: bucket.calls,
        netCny: cny(bucket.quota).toFixed(),
        verifiedCalls: bucket.verified,
        verifiedNetCny: verifiedNet.toFixed(),
        verifiedCostCny: bucket.verified ? bucket.verifiedCost.toFixed() : null,
        profitCny: bucket.verified ? profit.toFixed() : null,
        marginPct: bucket.verified && verifiedNet.gt(0) ? profit.times(100).dividedBy(verifiedNet).toFixed(4) : null,
        pendingCalls: bucket.pending,
        pendingNetCny: cny(bucket.pendingQuota).toFixed(),
        estimatedCalls: bucket.estimated,
        estimatedCostCny: bucket.estimated ? bucket.estimatedCost.toFixed() : null,
        estimatedProfitCny: bucket.estimated ? cny(bucket.estimatedQuota).minus(bucket.estimatedCost).toFixed() : null,
    };
}

export function marginRanking(a: MarginTotals, b: MarginTotals) {
    if (a.combinedProfitCny !== null && b.combinedProfitCny !== null)
        return decimal(a.combinedProfitCny).comparedTo(b.combinedProfitCny);
    if (a.combinedProfitCny !== null) return -1;
    if (b.combinedProfitCny !== null) return 1;
    return decimal(b.netCny).comparedTo(a.netCny) || b.calls - a.calls;
}

function unconfirmedReason(charge: Charge, ambiguous: boolean, success: boolean, estimate?: ProcurementEstimate) {
    if (ambiguous) return '编号匹配不唯一';
    if (!charge.settledInPeriod || !charge.hasDebit) return '结算待核';
    if (charge.quota === BigInt(0)) return charge.hasRefund ? '全额退款，采购待核' : '零扣费，采购待核';
    if (!success) return '结算待核';
    return estimate && 'reason' in estimate ? estimate.reason : '用量待核';
}

export function buildActualMargin(
    events: MarginEvent[],
    tasks: MarginTask[],
    costs: MarginCost[],
    start: number,
    end: number,
    labels: ModelLabels,
    onCharge?: (
        model: string,
        channel: number,
        group: string,
        detail: MarginChargeDetail,
        reviewableTask?: MarginTask,
    ) => void,
): ActualMarginReport {
    const byCostKey = new Map(
        costs.map((cost) => [costReferenceKey(cost.channel_id, cost.reference_kind, cost.reference_id), cost]),
    );
    const active = new Map(labels.activeModels.map((model) => [model.model, model.name]));
    const models = new Map<
        string,
        { totals: Bucket; channels: Map<string, Omit<MarginChannel, keyof MarginTotals> & { totals: Bucket }> }
    >();
    for (const model of active.keys()) models.set(model, { totals: empty(), channels: new Map() });
    const summary = empty();
    const charges = accumulateCharges(events, tasks, start, end);
    const referenceUses = new Map<string, number>();
    for (const charge of charges) {
        for (const [kind, id] of charge.references) {
            const key = costReferenceKey(charge.channel, kind, id);
            referenceUses.set(key, (referenceUses.get(key) ?? 0) + 1);
        }
    }

    for (const charge of charges) {
        const references = charge.references.map(([kind, id]) => costReferenceKey(charge.channel, kind, id));
        const found = references.filter((key) => byCostKey.has(key));
        const multiAttempt = !charge.task && charge.references.filter(([kind]) => kind === 'upstream').length > 1;
        // Multiple supplier aliases for one settlement are ambiguous. Pick a single invoice only when its identity is unique.
        const hasSettlement = charge.hasDebit || (charge.hasFailure && charge.quota === BigInt(0));
        const invoice =
            hasSettlement &&
            charge.settledInPeriod &&
            !multiAttempt &&
            found.length === 1 &&
            referenceUses.get(found[0]) === 1
                ? byCostKey.get(found[0])
                : undefined;
        if (!charge.hasDebit && charge.quota === BigInt(0) && (!charge.hasFailure || !invoice)) continue;

        const ambiguous = multiAttempt || found.length > 1 || references.some((key) => referenceUses.get(key)! > 1);
        const success =
            charge.settledInPeriod &&
            !charge.hasFailure &&
            charge.hasDebit &&
            (!charge.task || charge.taskRecord?.status === 'SUCCESS') &&
            charge.quota > BigInt(0);
        const canEstimate = success && !ambiguous && (charge.task || charge.eventIds.length === 1);
        const estimate =
            canEstimate && charge.debit ? labels.estimateCost?.(charge.debit, charge.taskRecord) : undefined;
        const estimateCny =
            invoice?.status === 'estimated'
                ? decimal(invoice.amount).times(invoice.cny_per_unit).toFixed()
                : (invoice?.estimate_cny?.toString() ?? (estimate && 'amount' in estimate ? estimate.amount : null));
        const cost =
            invoice ??
            (estimateCny === null
                ? undefined
                : {
                      status: 'estimated',
                      amount: estimateCny,
                      cny_per_unit: '1',
                  });
        const modelKey = labels.modelKey?.(charge.model, charge.group) ?? charge.model;
        const presentation = labels.groupPresentation?.(charge.group, charge.channel) ?? { group: charge.group };
        const { group } = presentation;
        if (onCharge) {
            const costCny = cost ? decimal(cost.amount).times(cost.cny_per_unit) : null;
            const delta =
                invoice?.status === 'verified' && estimateCny !== null && costCny ? costCny.minus(estimateCny) : null;
            const supplier = charge.taskRecord?.supplier;
            const billingUnits = supplier === 'kemei' ? 1_000_000 : supplier === 'aigas' ? 500_000 : null;
            const roundingOnly = !!(
                billingUnits &&
                estimateCny &&
                costCny &&
                delta &&
                !delta.isZero() &&
                decimal(estimateCny).times(billingUnits).round().equals(costCny.times(billingUnits))
            );
            const detail: MarginChargeDetail = {
                id: charge.id,
                eventIds: charge.eventIds,
                userId: charge.userId,
                time: charge.time,
                model: modelKey,
                channelId: charge.channel,
                channelName: charge.channelName,
                group,
                references: charge.references,
                netCny: cny(charge.quota).toFixed(),
                costCny: costCny?.toFixed() ?? null,
                estimateCny,
                costDeltaCny: delta?.toFixed() ?? null,
                roundingOnly,
                verifiedAt: invoice?.verified_at?.toISOString() ?? null,
                ...(!cost && { pendingReason: unconfirmedReason(charge, ambiguous, success, estimate) }),
                status: cost?.status === 'verified' || cost?.status === 'estimated' ? cost.status : 'pending',
            };
            onCharge(modelKey, charge.channel, group, detail, success && !ambiguous ? charge.taskRecord : undefined);
        }
        if (labels.includeInReport && !labels.includeInReport(charge.userId)) continue;
        let model = models.get(modelKey);
        if (!model) {
            model = { totals: empty(), channels: new Map() };
            models.set(modelKey, model);
        }
        const channelKey = JSON.stringify([charge.channel, group]);
        let channel = model.channels.get(channelKey);
        if (!channel) {
            channel = {
                totals: empty(),
                id: charge.channel,
                name: charge.channelName,
                ...presentation,
            };
            model.channels.set(channelKey, channel);
        }
        add(summary, charge, cost);
        add(model.totals, charge, cost);
        add(channel.totals, charge, cost);
    }

    return {
        summary: totals(summary),
        models: [...models.entries()]
            .map(([model, row]) => ({
                model,
                name: active.get(model) ?? model,
                ...totals(row.totals),
                channels: [...row.channels.values()]
                    .map(({ totals: bucket, ...channel }) => ({ ...channel, ...totals(bucket) }))
                    .sort(marginRanking),
            }))
            .sort(marginRanking),
    };
}
