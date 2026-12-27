import { NextRequest } from 'next/server';
import { expect, it, vi } from 'vitest';
import { GET } from '@/app/api/admin/margin-report/route';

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
        partnerRequestEvent: { findMany: async () => [] },
        upstreamMarginCost: { findMany: async () => [] },
    },
}));
vi.mock('@/lib/billing/margin-source', () => ({
    loadMarginEvents: async () => ({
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
    }),
}));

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
