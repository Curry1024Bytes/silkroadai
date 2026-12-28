import { Prisma } from '@prisma/client';
import { expect, it, vi } from 'vitest';
import {
    buildActualMargin,
    type MarginEvent,
    type MarginTask,
    type MarginChargeDetail,
} from '@/lib/billing/actual-margin';
import { createMarginEstimator, type PurchaseHistory } from '@/lib/billing/margin-estimate';
import { buildProfitOverview, buildProfitTransactions } from '@/lib/billing/profit-overview';

vi.mock('@/lib/newapi/quota-units', () => ({ QUOTA_PER_USD: 500000, USD_TO_CNY_RATE: 1 }));

const group = {
    key: 'video',
    newapi_group: 'public',
    newapi_channel_ids: [13],
    purchase_rate: new Prisma.Decimal('0.8'),
    created_at: new Date(0),
    updated_at: new Date(0),
};
const event: MarginEvent = {
    id: '1',
    user_id: '9',
    created_at: '120',
    type: '2',
    channel_id: '13',
    channel_name: 'test',
    group_name: 'public',
    model_name: 'doubao-seedance-2-0-mini-260615',
    quota: '500000',
    request_id: 'r1',
    upstream_request_id: null,
    task_id: 't1',
    is_task: true,
};
const task: MarginTask = {
    supplier: 'kemei',
    task_id: 't1',
    user_id: '9',
    channel_id: '13',
    submit_time: '120',
    finish_time: '215',
    first_charge_at: '120',
    last_charge_at: '120',
    status: 'SUCCESS',
    upstream_task_id: 'supplier1',
    lifecycle_loaded: true,
    upstream_model: 'artsdance-2-0-mini-260801',
    resolution: '480p',
    video_input: 'none',
    final_tokens: '60891',
};
const config = {
    version: 1,
    basis: 'video',
    video_unit: 'million_tokens',
    currency: 'cny',
    credits_per_cny: 1,
    upstream_multiplier: 0.49,
    retail_multiplier: 0.85,
    markup_percent: 0,
    source_note: 'test',
    token_rates: { input: null, output: null, cache_read: null, cache_write: null },
    variants: [
        {
            key: '480p-none',
            label: '无参考',
            resolution: '480p',
            audio: 'any',
            reference_video: 'without',
            price: 23,
            minimum_units: 1,
            step_units: 1,
        },
    ],
};
const revision = {
    rule: { tier: 'video' },
    channel_id: 13,
    upstream_model: event.model_name!,
    created_at: new Date(0),
    config,
};
const history: PurchaseHistory = { rates: [], fixed: [], revisions: [revision] };

it('uses the historical rate with cache and tool charges, independently of the retail group ratio', () => {
    const estimate = createMarginEstimator([group], [], {
        ...history,
        rates: [{ target: group.key, created_at: new Date(150000), params: '{"before":0.08,"after":0.8}' }],
    });
    const text = {
        ...event,
        task_id: null,
        is_task: false,
        model_name: 'gpt',
        prompt_tokens: 87306,
        completion_tokens: 8401,
        quota: '22383',
        billing: {
            billing_mode: 'tiered_expr',
            group_ratio: 0.1,
            cache_tokens: 79845,
            expr_b64: Buffer.from('tier("base", p * 8 + cr * 0.4 + c * 40)').toString('base64'),
            tool_surcharges: [{ count: 2, price: 10 }],
        },
    };
    expect(estimate(text)).toEqual({ amount: '0.03581328' });
    expect(estimate({ ...text, quota: '22200' })).toEqual({ reason: '计费口径待核' });
    expect(estimate({ ...text, channel_id: '24' })).toEqual({ reason: '缺采购价' });
});

it('prices exact replica, reference and model versions with final token usage and the price at submission', () => {
    const estimate = createMarginEstimator(
        [group],
        [
            {
                internal_group: 'private',
                public_group: 'public',
                model_name: event.model_name!,
                source_channel_ids: [13],
                replica_channel_ids: [26],
            },
        ],
        {
            ...history,
            revisions: [
                { ...revision, created_at: new Date(150000), config: { ...config, upstream_multiplier: 0.75 } },
                revision,
            ],
        },
    );
    const privateEvent = { ...event, group_name: 'private', channel_id: '26' };
    expect(estimate(privateEvent, { ...task, channel_id: '26' })).toEqual({ amount: '0.68624157' });
    expect(estimate(event, { ...task, video_input: 'video' })).toEqual({ reason: '缺采购价' });
    expect(estimate(event, { ...task, final_tokens: null })).toEqual({ reason: '用量待核' });
    expect(estimate(event, { ...task, delivered_model: 'different' })).toEqual({ reason: '计费口径待核' });
});

it('applies a fixed override only within its lifetime and handles per-call and second pricing', () => {
    const fixed = {
        tier: 'video',
        channel_id: 13,
        model: event.model_name!,
        condition: '480p·none',
        unit: 'million_tokens',
        purchase_cny: new Prisma.Decimal(12),
        effective_at: new Date(100000),
    };
    const estimate = createMarginEstimator([group], [], {
        ...history,
        fixed: [
            { ...fixed, purchase_cny: null, effective_at: new Date(140000) },
            fixed,
            { ...fixed, unit: 'second', condition: '' },
            { ...fixed, unit: 'call', condition: '' },
        ],
    });
    expect(estimate(event, task)).toEqual({ amount: '0.730692' });
    expect(estimate(event, { ...task, submit_time: '150' })).toEqual({ amount: '0.68624157' });
    expect(estimate(event, { ...task, seconds: '4' })).toEqual({ amount: '48' });
    expect(estimate(event, { ...task, calls: '1' })).toEqual({ amount: '12' });
    expect(estimate(event, { ...task, calls: '1', seconds: '4' })).toEqual({ reason: '用量待核' });
});

it('does not reuse a purchase price from another supplier release of the same public model', () => {
    const pro = { ...event, model_name: 'doubao-seedance-2-5-260628' };
    const old = 'artsdance-2-5-pro-260801';
    const current = 'artsdance-2-5-pro-261101';
    const estimate = createMarginEstimator([group], [], {
        ...history,
        revisions: [{ ...revision, upstream_model: old }],
    });
    expect(estimate(pro, { ...task, upstream_model: old })).toEqual({ amount: '0.68624157' });
    expect(estimate(pro, { ...task, upstream_model: current })).toEqual({ reason: '缺采购价' });
    expect(estimate(pro, { ...task, upstream_model: current, delivered_model: old })).toEqual({
        reason: '计费口径待核',
    });
});

it('recognizes a cross-day settlement once, keeps its original estimate and sums both types of margin', () => {
    const rows: MarginChargeDetail[] = [];
    const opts = { activeModels: [], estimateCost: createMarginEstimator([group], [], history) };
    expect(buildActualMargin([event], [task], [], 100, 200, opts).summary.calls).toBe(0);
    const report = buildActualMargin(
        [event, { ...event, id: '2', task_id: 't2' }],
        [task, { ...task, task_id: 't2', upstream_task_id: 'supplier2' }],
        [
            {
                channel_id: 13,
                reference_kind: 'task',
                reference_id: 'supplier1',
                amount: '0.686242',
                cny_per_unit: '1',
                status: 'verified',
            },
        ],
        200,
        300,
        opts,
        (_m, _c, _g, row) => rows.push(row),
    );
    expect(rows[0]).toMatchObject({
        time: 215,
        costDeltaCny: '0.00000043',
        roundingOnly: true,
        estimateCny: '0.68624157',
        status: 'verified',
    });
    expect(report.summary).toMatchObject({
        combinedCostCny: '1.37248357',
        combinedProfitCny: '0.62751643',
        verifiedCalls: 1,
        estimatedCalls: 1,
    });
    const transactions = buildProfitTransactions(rows, [], [], 'platform');
    const overview = buildProfitOverview(transactions, '1970-01-01', '1970-01-01');
    expect(overview.platformTotal).toMatchObject({
        combinedProfitCny: '0.62751643',
        costDeltaCny: '0.00000043',
        comparedCalls: 1,
    });
    expect(overview.daily[0]).toMatchObject({ platformProfitCny: '0.62751643', estimatedCalls: 1, verifiedCalls: 1 });
});

it('does not turn unresolved, failed or fully refunded orders into estimated expenses', () => {
    const opts = { activeModels: [], estimateCost: createMarginEstimator([group], [], history) };
    for (const status of ['FAILURE', 'IN_PROGRESS']) {
        expect(buildActualMargin([event], [{ ...task, status }], [], 100, 300, opts).summary.pendingCalls).toBe(1);
    }
    const reasons: (string | undefined)[] = [];
    const report = buildActualMargin(
        [event, { ...event, id: '2', type: '6' }, { ...event, id: '3', task_id: null, is_task: false, quota: '0' }],
        [{ ...task, status: 'FAILURE' }],
        [],
        100,
        300,
        opts,
        (_model, _channel, _group, row) => reasons.push(row.pendingReason),
    );
    expect(report.summary).toMatchObject({ pendingCalls: 2, combinedProfitCny: null });
    expect(reasons).toEqual(['全额退款，采购待核', '零扣费，采购待核']);
});
