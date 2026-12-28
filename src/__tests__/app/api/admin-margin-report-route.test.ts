import { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/admin/margin-report/route';

const fixtures = vi.hoisted(() => ({
    owners: vi.fn().mockResolvedValue([]),
    settlements: vi.fn().mockResolvedValue([]),
    costs: vi.fn().mockResolvedValue([]),
    source: vi.fn(),
}));

vi.mock('@/lib/admin/auth', () => ({ resolveAdmin: async () => ({ role: 'superadmin' }) }));
vi.mock('@/lib/admin-auth', () => ({ unauthorizedResponse: vi.fn() }));
vi.mock('@/lib/db', () => ({
    prisma: {
        user: {
            findMany: async () => [
                { id: 'user-1', newapi_user_id: 1, tenant_id: null, email: 'test@example.test', nickname: null },
            ],
        },
        tenant: { findMany: async () => [] },
        adminAuditLog: { findMany: async () => [] },
        modelQualityRoundKey: { groupBy: async () => [{ newapi_user_id: 1 }] },
        marginMediaPrice: { findMany: async () => [] },
        pricingCostRuleRevision: { findMany: async () => [] },
        marginReviewRun: { findFirst: async () => null },
        partnerOwnerRelayIdentity: { findMany: fixtures.owners },
        catalogModel: {
            findMany: async () => [
                { slug: 'sd-2.5-flash-480P', upstream_map: { sd: {} } },
                { slug: 'sd-2.5-flash-720P', upstream_map: { sd: {} } },
            ],
        },
        channelGroup: {
            findMany: async () => [{ key: 'sd', newapi_group: 'SD特惠', display_name: 'SD特惠', enabled: true }],
        },
        customerModelBillingGroup: { findMany: async () => [] },
        partnerRequestEvent: { findMany: fixtures.settlements },
        upstreamMarginCost: { findMany: fixtures.costs },
    },
}));
vi.mock('@/lib/billing/margin-source', () => ({ loadMarginEvents: fixtures.source }));

beforeEach(() => {
    fixtures.owners.mockResolvedValue([]);
    fixtures.settlements.mockResolvedValue([]);
    fixtures.costs.mockResolvedValue([]);
    fixtures.source.mockImplementation(async () => ({
        events: [
            ['sd-2.5-flash-720P', 'SD特惠'],
            ['sd-2.5-flash-720-novideo', 'SD特惠'],
            ['sd-2.5-flash-480P', 'SD特惠'],
            ['sd-2.5-flash-720anci', 'SD特惠-按次'],
            ['sd-2.5-flash-720-novideo', 'other'],
        ].map(([model_name, group_name], index) => ({
            id: String(index),
            user_id: '1',
            channel_id: '21',
            task_id: 'task_' + index,
            created_at: '1797768000',
            type: '2',
            quota: '500000',
            model_name,
            group_name,
        })),
        tasks: [],
    }));
});

it('groups retired Flash charges and details only within the SD seconds group', async () => {
    const url = new URL('https://example.test/api/admin/margin-report?start=2026-12-20&end=2026-12-20');
    const report = await GET(new NextRequest(url));
    expect(report.status).toBe(200);
    const { models, summary, profitOverview } = await report.json();
    expect(summary.calls).toBe(5);
    expect(models).toHaveLength(3);
    expect(models).toEqual(
        expect.arrayContaining([
            expect.objectContaining({ model: 'sd-2.5-flash', calls: 3 }),
            expect.objectContaining({ model: 'sd-2.5-flash-720anci', calls: 1 }),
            expect.objectContaining({ model: 'sd-2.5-flash-720-novideo', calls: 1 }),
        ]),
    );
    expect(profitOverview).toMatchObject({
        mainCustomers: { calls: 5, pendingCalls: 5 },
        partnerWholesale: { calls: 0 },
        agentRetail: { calls: 0 },
    });
    url.searchParams.set('view', 'transactions');
    const transactions = await GET(new NextRequest(url));
    const transactionPayload = await transactions.json();
    expect(transactionPayload.total).toBe(5);
    expect(transactionPayload.transactions).toEqual(
        expect.arrayContaining([
            expect.objectContaining({
                business: 'main_customer',
                customerLabel: 'test@example.test',
                platformStatus: 'pending',
            }),
        ]),
    );
    url.searchParams.delete('view');
    url.searchParams.set('model', 'sd-2.5-flash');
    url.searchParams.set('group', 'SD特惠');
    url.searchParams.set('channel', '21');
    const details = await GET(new NextRequest(url));
    expect(await details.json()).toMatchObject({ total: 3, charges: [{ id: '0' }, { id: '1' }, { id: '2' }] });
});

it('keeps the dedicated owner account in wholesale and out of main-site revenue and retail margins', async () => {
    fixtures.owners.mockResolvedValue([{ newapi_user_id: 7, tenant_id: 'p', tenant: { brand_name: '代理甲' } }]);
    fixtures.source.mockResolvedValue({
        events: [
            {
                id: '42',
                user_id: '7',
                channel_id: '21',
                request_id: 'req-42',
                created_at: '1797768000',
                type: '2',
                quota: '500000',
                model_name: 'owner-only',
                group_name: 'other',
            },
        ],
        tasks: [],
    });
    fixtures.settlements.mockResolvedValue([
        {
            newapi_log_id: 42,
            request_id: 'request',
            retail_cny: '0',
            wholesale_cny: '0.55',
            request: { owner_call: true, status: 'settled', tenant: { brand_name: '代理甲' } },
        },
    ]);
    fixtures.costs.mockResolvedValue([
        {
            channel_id: 21,
            reference_kind: 'request',
            reference_id: 'req-42',
            amount: '0.4',
            estimate_cny: '0.35',
            status: 'verified',
            cny_per_unit: '1',
        },
    ]);
    const url = new URL('https://example.test/api/admin/margin-report?start=2026-12-20&end=2026-12-20');
    const report = await (await GET(new NextRequest(url))).json();
    expect(fixtures.source).toHaveBeenLastCalledWith([1, 7], expect.any(Number), expect.any(Number), [1]);
    expect(report.summary.calls).toBe(0);
    expect(report.models).not.toContainEqual(expect.objectContaining({ model: 'owner-only' }));
    expect(report.profitOverview).toMatchObject({
        partnerWholesale: { calls: 1, combinedProfitCny: '0.15' },
        agentRetail: { calls: 0 },
        platformTotal: { combinedProfitCny: '0.15', costDeltaCny: '0.05' },
    });
    url.searchParams.set('view', 'transactions');
    url.searchParams.set('type', 'partner_self');
    url.searchParams.set('status', 'difference');
    expect(await (await GET(new NextRequest(url))).json()).toMatchObject({
        total: 1,
        transactions: [{ business: 'partner_self', platformProfitCny: '0.15', partnerProfitCny: null }],
    });
    url.searchParams.set('status', 'estimated');
    expect(await (await GET(new NextRequest(url))).json()).toMatchObject({ total: 0 });
});
