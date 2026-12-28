import { Prisma } from '@prisma/client';
import { parseLoggedBill, estimateBill, quotaMatches } from '@/lib/admin/pricing-bill-check';
import { calculateCostSample, pricingCostConfigSchema } from '@/lib/admin/pricing-cost';
import { parseTieredPricingExpression, type TieredPricingTier } from '@/lib/admin/pricing-tiered-expression';
import { QUOTA_PER_USD, USD_TO_CNY_RATE } from '@/lib/newapi/quota-units';
import { UPSTREAM_TO_CLIENT_MODEL } from '@/lib/seedance/upstream-models';
import type { EstimateCost, MarginEvent, MarginTask, ProcurementEstimate } from './actual-margin';

export interface PurchaseGroup {
    key: string;
    newapi_group: string;
    newapi_channel_ids: number[];
    purchase_rate: Prisma.Decimal | null;
    created_at: Date;
    updated_at: Date;
}
export interface PurchaseReplica {
    internal_group: string;
    public_group: string;
    model_name: string;
    source_channel_ids: number[];
    replica_channel_ids: number[];
}
export interface PurchaseHistory {
    rates: { target: string | null; params: string | null; created_at: Date }[];
    fixed: {
        tier: string;
        channel_id: number;
        model: string;
        condition: string;
        unit: string;
        purchase_cny: Prisma.Decimal | null;
        effective_at: Date;
    }[];
    revisions: {
        rule: { tier: string };
        channel_id: number;
        upstream_model: string;
        created_at: Date;
        config: unknown;
    }[];
}

const missing = { reason: '缺采购价' };
const incomplete = { reason: '用量待核' };
const mismatch = { reason: '计费口径待核' };
const units = { base_fx: USD_TO_CNY_RATE, quota_per_usd: QUOTA_PER_USD };
const clientModel = (name: string) =>
    Object.hasOwn(UPSTREAM_TO_CLIENT_MODEL, name) ? UPSTREAM_TO_CLIENT_MODEL[name] : name;

export function taskModelMatches(task: MarginTask, model: string) {
    const names = [model, task.origin_model, task.upstream_model, task.delivered_model].filter(
        (name): name is string => !!name,
    );
    // Two distinct upstream releases can share a public name.
    const releases = new Set(names.filter((name) => Object.hasOwn(UPSTREAM_TO_CLIENT_MODEL, name)));
    return releases.size <= 1 && names.every((value) => clientModel(value) === clientModel(model));
}

function tokenCost(
    event: MarginEvent,
    rate: number | null,
    expressions: Map<string, TieredPricingTier[] | null>,
): ProcurementEstimate {
    if (!rate || rate <= 0) return missing;
    const encoded = event.billing?.expr_b64;
    if (!event.billing || event.prompt_tokens == null || event.completion_tokens == null) return incomplete;
    if (typeof encoded === 'string' && encoded.length <= 32_768 && !expressions.has(encoded)) {
        try {
            const expression = Buffer.from(encoded, 'base64').toString('utf8');
            expressions.set(encoded, parseTieredPricingExpression(expression).tiers);
        } catch {
            expressions.set(encoded, null);
        }
    }
    const tiers = typeof encoded === 'string' ? expressions.get(encoded) : null;
    const bill = parseLoggedBill({
        request_id: event.request_id ?? '',
        created_at: Number(event.created_at),
        model_name: event.model_name!,
        group: event.group_name!,
        channel: Number(event.channel_id),
        quota: Number(event.quota),
        prompt_tokens: Number(event.prompt_tokens),
        completion_tokens: Number(event.completion_tokens),
        other: JSON.stringify(event.billing),
    });
    const ratio = bill.recorded.user_group_ratio ?? bill.recorded.group_ratio;
    if (!ratio || ratio <= 0 || !Number.isSafeInteger(bill.quota)) return mismatch;
    const { model_ratio, completion_ratio, cache_ratio, cache_creation_ratio, model_price } = bill.recorded;
    const input = (model_ratio ?? 0) * (1_000_000 / QUOTA_PER_USD);
    if (
        bill.recorded.tiered
            ? !tiers
            : input <= 0 || completion_ratio === null || model_price !== null || event.billing.billing_mode
    )
        return mismatch;
    const quote = estimateBill(
        bill.recorded.tiered
            ? { mode: 'tiered', tiers: tiers! }
            : {
                  mode: 'token',
                  input,
                  output: input * completion_ratio!,
                  cache_read: cache_ratio === null ? null : input * cache_ratio,
                  cache_write: cache_creation_ratio === null ? null : input * cache_creation_ratio,
              },
        bill.usage,
        ratio,
        rate,
        units,
    );
    let tools = new Prisma.Decimal(0);
    if (Array.isArray(event.billing.tool_surcharges)) {
        for (const item of event.billing.tool_surcharges) {
            if (
                !Number.isSafeInteger(item?.count) ||
                item.count <= 0 ||
                !Number.isFinite(item.price) ||
                item.price <= 0
            )
                return mismatch;
            tools = tools.plus(new Prisma.Decimal(item.price).times(item.count).div(1000));
        }
    }
    const toolQuota = tools.times(QUOTA_PER_USD).times(ratio).toNumber();
    if (!quotaMatches(quote.quota + toolQuota, bill.quota)) return mismatch;
    const official = quote.lines
        .reduce((sum, line) => sum.plus(new Prisma.Decimal(line.price).mul(line.tokens)), new Prisma.Decimal(0))
        .div(1_000_000)
        .plus(tools);
    if (official.lte(0)) return incomplete;
    return { amount: official.mul(rate).mul(USD_TO_CNY_RATE).toFixed() };
}

function mediaUsage(event: MarginEvent, task?: MarginTask) {
    // The billing snapshot determines the unit, even if a provider also returns token usage.
    if (task?.calls != null && task.seconds != null) return null;
    if (task?.calls != null) return { unit: 'call', condition: '', count: Number(task.calls) };
    if (task?.seconds != null)
        return { unit: 'second', condition: '', count: Number(task.final_seconds ?? task.seconds) };
    if (task?.video_input != null || task?.final_tokens != null) {
        const resolution = (task.final_resolution || task.resolution)?.toLowerCase();
        if (
            !resolution ||
            !['none', 'video'].includes(task.video_input ?? '') ||
            (task.resolution && resolution !== task.resolution.toLowerCase())
        )
            return null;
        return {
            unit: 'million_tokens',
            condition: resolution + '·' + task.video_input,
            count: Number(task.final_tokens),
        };
    }
    if (task) return null;
    const tier = String(event.billing?.matched_tier ?? '').toLowerCase();
    if (event.billing?.image_count != null)
        return {
            unit: 'image',
            condition: /^[124]k$/.test(tier) ? tier : '',
            count: Number(event.billing.image_count),
        };
    if (event.billing?.billing_unit === 'request' && !tier) return { unit: 'call', condition: '', count: 1 };
    return null;
}

// Inputs are newest-first, including the reset entry when a fixed override is removed.
export function createMarginEstimator(
    groups: PurchaseGroup[],
    replicas: PurchaseReplica[],
    history: PurchaseHistory,
): EstimateCost {
    const expressions = new Map<string, TieredPricingTier[] | null>();
    const rateChanges = history.rates.map((row) => {
        let before: number | null = null;
        let after: number | null = null;
        try {
            const data = JSON.parse(row.params ?? '{}');
            if (Number.isFinite(data.before)) before = data.before;
            if (Number.isFinite(data.after)) after = data.after;
        } catch {
            /* An unreadable revision cannot establish a purchase rate. */
        }
        return { key: row.target, at: row.created_at.getTime(), before, after };
    });
    const revisions = history.revisions.map((row) => ({
        ...row,
        config: pricingCostConfigSchema.safeParse(row.config).data,
    }));
    return (event, task) => {
        const at = Number(task?.submit_time || event.created_at) * 1000;
        const model = event.model_name;
        if (!model || !Number.isFinite(at)) return incomplete;
        if (task && !taskModelMatches(task, model)) return mismatch;
        const channel = Number(event.channel_id);
        const replica = replicas.find(
            (row) =>
                row.internal_group === event.group_name &&
                row.replica_channel_ids.includes(channel) &&
                row.model_name === model,
        );
        if (replica && replica.source_channel_ids.length !== 1) return mismatch;
        const source = replica?.source_channel_ids[0] ?? channel;
        const groupName = replica?.public_group ?? event.group_name;
        const matches = groups.filter(
            (row) => row.newapi_group === groupName && row.newapi_channel_ids.includes(source),
        );
        if (matches.length !== 1) return missing;
        const group = matches[0];
        const usage = mediaUsage(event, task);
        if (!usage) {
            if (task || event.billing?.billing_unit === 'request') return incomplete;
            if (at < group.created_at.getTime()) return missing;
            const changes = rateChanges.filter(
                (change) => change.key === group.key && change.at >= group.created_at.getTime(),
            );
            const revision = changes.find((change) => change.at <= at);
            const rate = revision
                ? revision.after
                : changes.length
                  ? changes[changes.length - 1].before
                  : group.updated_at.getTime() <= at
                    ? Number(group.purchase_rate)
                    : null;
            return tokenCost(event, rate, expressions);
        }
        const { unit, condition, count } = usage;
        if (!Number.isSafeInteger(count) || count <= 0) return incomplete;
        // A public price applies to its mapped release. A release-specific price needs that exact release.
        const priceModels = new Set([
            clientModel(model),
            model,
            task?.origin_model,
            task?.upstream_model,
            task?.delivered_model,
        ]);
        const fixed = history.fixed.find(
            (row) =>
                row.tier === group.key &&
                row.channel_id === source &&
                priceModels.has(row.model) &&
                row.unit === unit &&
                row.condition === condition &&
                row.effective_at.getTime() <= at,
        );
        if (fixed?.purchase_cny != null) {
            return {
                amount: fixed.purchase_cny
                    .times(count)
                    .div(unit === 'million_tokens' ? 1_000_000 : 1)
                    .toFixed(),
            };
        }
        const config = revisions.find(
            (row) =>
                row.rule.tier === group.key &&
                row.channel_id === source &&
                priceModels.has(row.upstream_model) &&
                row.created_at.getTime() <= at,
        )?.config;
        if (!config || config.upstream_multiplier == null || config.basis === 'token') return missing;
        const expected = config.basis === 'image' ? 'image' : (config.video_unit ?? 'second');
        if (unit !== expected && !(unit === 'call' && expected === 'image')) return mismatch;
        const variants = config.variants.filter((variant) => {
            if (unit === 'million_tokens')
                return (
                    variant.resolution.toLowerCase() === condition.split('·')[0] &&
                    variant.reference_video === (task?.video_input === 'video' ? 'with' : 'without')
                );
            return !condition || variant.resolution.toLowerCase() === condition;
        });
        if (variants.length !== 1) return missing;
        try {
            const sample = calculateCostSample(config, variants[0].key, count);
            return sample.cost === null ? missing : { amount: new Prisma.Decimal(sample.cost).toFixed() };
        } catch {
            return mismatch;
        }
    };
}
