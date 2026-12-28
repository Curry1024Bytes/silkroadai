import { Prisma } from '@prisma/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { MarginEvent, ReviewCandidate } from '@/lib/billing/actual-margin';
import { loadMarginEvents, MarginSourceError } from '@/lib/billing/margin-source';
import { matchAigas, matchKemei } from '@/lib/billing/margin-supplier';
import { reviewWindow, runMarginReview, saveSupplierInvoice } from '@/lib/scheduler/margin-review';
import { prisma } from '@/lib/db';

vi.mock('@/lib/db', () => ({
    prisma: {
        marginReviewRun: {
            findUnique: vi.fn(),
            findFirst: vi.fn(),
            createMany: vi.fn(),
            updateMany: vi.fn(),
        },
        user: { findMany: vi.fn(async () => []) },
    },
}));
vi.mock('@/lib/billing/margin-source', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/billing/margin-source')>()),
    loadMarginEvents: vi.fn(async () => ({ events: [], tasks: [] })),
}));
vi.mock('@/lib/billing/margin-ledger', () => ({
    relayOwners: vi.fn(async () => []),
    loadProcurement: vi.fn(async () => ({ monitorIds: [9], estimateCost: () => ({ amount: '0.68624157' }) })),
    loadMarginCosts: vi.fn(async () => []),
}));

afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

const candidate: ReviewCandidate = {
    task: {
        task_id: 'local',
        supplier: 'kemei',
        upstream_task_id: 'supplier1',
        user_id: '9',
        channel_id: '13',
        status: 'SUCCESS',
        submit_time: '100',
        finish_time: '110',
        first_charge_at: '100',
        last_charge_at: '110',
        upstream_model: 'artsdance-2-0-mini-260801',
        final_tokens: '60891',
        resolution: '480p',
        video_input: 'none',
    },
    charge: {
        id: '3',
        userId: '9',
        time: 110,
        channelId: 13,
        model: 'doubao-seedance-2-0-mini-260615',
        channelName: 'test',
        group: 'test',
        eventIds: ['3'],
        references: [
            ['task', 'supplier1'],
            ['task', 'local'],
        ],
        netCny: '1',
        costCny: '0.68624157',
        estimateCny: '0.68624157',
        status: 'estimated',
    },
};

const now = new Date('2026-12-28T01:00:00Z');
const submitted = String(now.getTime() / 1000 - 120);
const settled = String(now.getTime() / 1000 - 60);
function order(id: string) {
    const task = {
        ...candidate.task,
        task_id: id,
        upstream_task_id: 'supplier-' + id,
        submit_time: submitted,
        finish_time: settled,
        first_charge_at: submitted,
        last_charge_at: submitted,
    };
    const event: MarginEvent = {
        id,
        task_id: id,
        created_at: submitted,
        type: '2',
        is_task: true,
        channel_id: task.channel_id,
        channel_name: 'test',
        user_id: task.user_id,
        group_name: 'test',
        model_name: candidate.charge.model,
        request_id: null,
        upstream_request_id: null,
        quota: '500000',
    };
    return { task, event };
}

it('splits large review windows and distinguishes missing credentials, task IDs and pending settlements', async () => {
    const jobs = prisma.marginReviewRun;
    vi.mocked(jobs.findUnique).mockResolvedValue(null);
    vi.mocked(jobs.createMany).mockResolvedValueOnce({ count: 1 });
    vi.stubEnv('MARGIN_KEMEI_LOG_TOKEN', '');
    vi.stubGlobal('fetch', vi.fn());
    const first = order('1');
    const second = order('2');
    const third = order('3');
    vi.mocked(loadMarginEvents)
        .mockRejectedValueOnce(new MarginSourceError('range_too_large'))
        .mockResolvedValueOnce({ events: [], tasks: [] })
        .mockResolvedValueOnce({
            events: [first.event, second.event, third.event],
            tasks: [first.task, { ...second.task, upstream_task_id: null }, { ...third.task, status: 'IN_PROGRESS' }],
        });
    await runMarginReview(now);
    expect(loadMarginEvents).toHaveBeenCalledTimes(3);
    expect(fetch).not.toHaveBeenCalled();
    expect(jobs.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
            data: expect.objectContaining({
                status: 'partial',
                result: expect.objectContaining({ unconfigured: 1, unlinked: 1, deferred: 1, failed: 0 }),
            }),
        }),
    );
});

it('pauses only the rate-limited supplier and still checks the other supplier', async () => {
    const jobs = prisma.marginReviewRun;
    vi.mocked(jobs.findUnique).mockResolvedValue(null);
    vi.mocked(jobs.createMany).mockResolvedValueOnce({ count: 1 });
    vi.stubEnv('MARGIN_KEMEI_LOG_TOKEN', 'test');
    vi.stubEnv('MARGIN_AIGAS_LOG_TOKEN', 'test');
    vi.stubEnv('MARGIN_AIGAS_USER_ID', '6');
    const read = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 429 }))
        .mockResolvedValueOnce(
            Response.json({ data: { quota_per_unit: 500000, quota_display_type: 'CNY', usd_exchange_rate: 1 } }),
        )
        .mockResolvedValueOnce(Response.json({ success: true, data: { total: 0, items: [] } }));
    vi.stubGlobal('fetch', read);
    const first = order('1');
    const second = order('2');
    const third = order('3');
    vi.mocked(loadMarginEvents).mockResolvedValueOnce({
        events: [first.event, second.event, { ...third.event, channel_id: '21' }],
        tasks: [first.task, second.task, { ...third.task, supplier: 'aigas', channel_id: '21' }],
    });
    await runMarginReview(now);
    expect(read.mock.calls.map(([url]) => url.pathname)).toEqual(['/v1/logs', '/api/status', '/api/task/self']);
    expect(read.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true);
    expect(jobs.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
            data: expect.objectContaining({
                status: 'failed',
                result: expect.objectContaining({ failed: 2, unmatched: 1, unconfigured: 0, unlinked: 0 }),
            }),
        }),
    );
});

it('uses the previous cutoff before 09:00 Beijing, retries gaps and claims one job per business date', async () => {
    expect(reviewWindow(new Date('2026-12-28T00:59:59Z')).day).toBe('2026-12-27');
    const now = new Date('2026-12-28T01:00:00Z');
    const window = reviewWindow(now);
    expect(window.day).toBe('2026-12-28');
    expect(window.end - window.start).toBe(72 * 3600);
    expect(reviewWindow(now, '2026-12-23').start).toBe(Date.parse('2026-12-23T01:00:00Z') / 1000);
    const jobs = prisma.marginReviewRun;
    vi.mocked(jobs.findUnique).mockResolvedValue(null);
    vi.mocked(jobs.createMany).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await Promise.all([runMarginReview(now), runMarginReview(now)]);
    expect(jobs.updateMany).toHaveBeenCalledTimes(1);
    expect(jobs.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
            where: { day: '2026-12-28', started_at: now, status: 'running' },
            data: expect.objectContaining({ status: 'done' }),
        }),
    );
});

it('matches only a single completed Kemei bill with the same task, usage, model, and cash amount', () => {
    const row = {
        log_id: 'log_1',
        model: candidate.task.upstream_model,
        status_code: 200,
        is_completed: 1,
        has_video: 0,
        completion_tokens: 60891,
        cost: 0.686242,
    };
    const taskLog = { total: 1, data: [{ ...row, task_id: 'supplier1' }] };
    const bill = { total: 1, data: [{ ...row, pre_deduct_gift: 0 }], total_system_cost: 0.686242, total_gift_cost: 0 };
    expect(matchKemei(candidate, bill, taskLog)).toEqual({ supplierRef: 'kemei:log_1', amount: '0.686242' });
    for (const mismatch of [
        { task_id: 'another' },
        { log_id: 'other' },
        { model: 'other' },
        { is_completed: 0 },
        { has_video: 1 },
        { completion_tokens: 60892 },
        { cost: 8 },
    ]) {
        expect(matchKemei(candidate, bill, { ...taskLog, data: [{ ...taskLog.data[0], ...mismatch }] })).toBeNull();
    }
    expect(matchKemei(candidate, { ...bill, total_gift_cost: 0.1 }, taskLog)).toBeNull();
    expect(matchKemei(candidate, { ...bill, total: 2 }, taskLog)).toBeNull();
});

it('uses AIGAS final task quota and validates account and model', () => {
    const video = {
        ...candidate,
        task: {
            ...candidate.task,
            supplier: 'aigas' as const,
            channel_id: '21',
            upstream_model: 'sd-2.5-720P',
            seconds: '13',
        },
        charge: { ...candidate.charge, channelId: 21, model: 'sd-2.5-720P' },
    };
    const item = {
        user_id: 6,
        task_id: 'supplier1',
        status: 'SUCCESS',
        finish_time: 110,
        quota: 2925000,
        properties: { origin_model_name: 'sd-2.5-720P' },
    };
    const bill = { success: true, data: { total: 1, items: [item] } };
    expect(matchAigas(video, bill, '6')).toEqual({ supplierRef: 'aigas:supplier1', amount: '5.85' });
    expect(matchAigas(video, bill, '7')).toBeNull();
    expect(
        matchAigas(video, { success: true, data: { total: 1, items: [{ ...item, data: { seconds: 12 } }] } }, '6'),
    ).toBeNull();
    expect(
        matchAigas(video, { success: true, data: { total: 1, items: [{ ...item, status: 'FAILURE' }] } }, '6'),
    ).toBeNull();
    expect(matchAigas(candidate, bill, '6')).toBeNull();
});

it('keeps the original estimate, does not overwrite manual evidence and records corrections only once', async () => {
    const costs = { findMany: vi.fn(), create: vi.fn(), update: vi.fn() };
    const tx = { upstreamMarginCost: costs } as unknown as Prisma.TransactionClient;
    const invoice = { supplierRef: 'kemei:log_1', amount: '0.686242' };
    costs.findMany.mockResolvedValueOnce([]);
    expect(await saveSupplierInvoice(tx, candidate, invoice)).toBe('verified');
    expect(costs.create.mock.calls[0][0].data).toMatchObject({ estimate_cny: '0.68624157', amount: '0.686242' });
    const existing = {
        id: 'x',
        status: 'verified',
        amount: new Prisma.Decimal('0.686242'),
        cny_per_unit: new Prisma.Decimal(1),
        supplier_ref: 'kemei:log_1',
    };
    costs.findMany
        .mockResolvedValueOnce([existing])
        .mockResolvedValueOnce([{ ...existing, supplier_ref: null }])
        .mockResolvedValueOnce([existing]);
    expect(await saveSupplierInvoice(tx, candidate, invoice)).toBe('matched');
    const next = { ...invoice, amount: '0.7' };
    expect(await saveSupplierInvoice(tx, candidate, next)).toBe('conflict');
    expect(await saveSupplierInvoice(tx, candidate, next)).toBe('corrected');
    expect(costs.update).toHaveBeenCalledTimes(1);
    expect(costs.update.mock.calls[0][0].data.corrections[0].amount).toBe('0.686242');
});
