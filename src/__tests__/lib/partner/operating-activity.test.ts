import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    getPartnerOperatingBalance,
    listPartnerActivity,
    listPartnerFunding,
    listUnconfirmedPartnerRequests,
    readPartnerActivityFilters,
} from '@/lib/partner/operating-activity';

const mocks = vi.hoisted(() => ({
    findEvents: vi.fn(),
    aggregateEvents: vi.fn(),
    findRequests: vi.fn(),
    countRequests: vi.fn(),
    findTenant: vi.fn(),
    findOrders: vi.fn(),
    countOrders: vi.fn(),
    transaction: vi.fn((queries: Promise<unknown>[]) => Promise.all(queries)),
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        tenant: { findUniqueOrThrow: mocks.findTenant },
        order: { findMany: mocks.findOrders, count: mocks.countOrders },
        partnerRequestEvent: { findMany: mocks.findEvents, aggregate: mocks.aggregateEvents },
        partnerRequest: { findMany: mocks.findRequests, count: mocks.countRequests },
        $transaction: mocks.transaction,
    },
}));

function decimal(amount: number) {
    return new Prisma.Decimal(amount);
}

beforeEach(() => vi.clearAllMocks());

describe('partner operating activity', () => {
    it('interprets day filters using Beijing time and rejects invalid or reversed dates', () => {
        const filters = readPartnerActivityFilters(new URLSearchParams('from=2026-11-28&to=2026-11-29'));
        expect(filters?.occurredAt).toEqual({
            gte: new Date('2026-11-27T16:00:00Z'),
            lt: new Date('2026-11-29T16:00:00Z'),
        });
        expect(readPartnerActivityFilters(new URLSearchParams('from=2026-11-31'))).toBeNull();
        expect(readPartnerActivityFilters(new URLSearchParams('from=2026-11-29&to=2026-11-28'))).toBeNull();
    });

    it('isolates the tenant and applies identical filters to the page and its full-interval totals', async () => {
        const filters = readPartnerActivityFilters(
            new URLSearchParams('customer=alice&model=video&page=2&page_size=3'),
        )!;
        const where = {
            occurred_at: {},
            request: { tenant_id: 'partner-a', user_label: { contains: 'alice', mode: 'insensitive' }, model: 'video' },
        };
        mocks.findEvents.mockResolvedValue([
            { retail_cny: decimal(10), wholesale_cny: decimal(6), request: { owner_call: false } },
            { retail_cny: decimal(-5), wholesale_cny: decimal(-3), request: { owner_call: false } },
            { retail_cny: decimal(0), wholesale_cny: decimal(2), request: { owner_call: true } },
        ]);
        mocks.aggregateEvents
            .mockResolvedValueOnce({
                _sum: { retail_cny: decimal(15), wholesale_cny: decimal(9) },
                _count: { _all: 4 },
            })
            .mockResolvedValueOnce({ _sum: { wholesale_cny: decimal(2) }, _count: { _all: 1 } });

        const result = await listPartnerActivity('partner-a', filters);

        expect(mocks.findEvents).toHaveBeenCalledWith(expect.objectContaining({ where, skip: 3, take: 3 }));
        expect(mocks.aggregateEvents).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ where: { AND: [where, { request: { owner_call: false } }] } }),
        );
        expect(mocks.aggregateEvents).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ where: { AND: [where, { request: { owner_call: true } }] } }),
        );
        expect(result.rows.map((row) => row.profit_cny.toString())).toEqual(['4', '-2', '0']);
        expect(result).toMatchObject({
            total: 5,
            page: 2,
            pageSize: 3,
            totals: { retailCny: '15', wholesaleCny: '11', profitCny: '6' },
        });
    });

    it('displays a negative book balance with zero available for new calls', async () => {
        mocks.findTenant.mockResolvedValue({
            prepaid_balance_cny: decimal(-1),
            partner_reserved_cny: decimal(3),
            partner_owner_id: 'owner-a',
            status: 'active',
        });
        await expect(getPartnerOperatingBalance('partner-a')).resolves.toEqual({
            balanceCny: '-1',
            reservedCny: '3',
            availableCny: '0',
            ownerId: 'owner-a',
            active: true,
        });
        expect(mocks.findTenant).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'partner-a' } }));
    });

    it('includes legacy recharge orders only when their operating credit was recorded', async () => {
        mocks.findOrders.mockResolvedValue([]);
        mocks.countOrders.mockResolvedValue(0);
        await listPartnerFunding('partner-a', 1, 25);
        const where = {
            tenant_id: 'partner-a',
            status: 'COMPLETED',
            OR: [
                { orderType: { in: ['partner_activation', 'partner_balance'] } },
                { orderType: 'balance', auditLogs: { some: { action: 'PARTNER_BALANCE_FUNDED' } } },
            ],
        };
        expect(mocks.findOrders).toHaveBeenCalledWith(expect.objectContaining({ where }));
        expect(mocks.countOrders).toHaveBeenCalledWith({ where });
    });

    it('pages overdue requests missing an upstream ID or an initial charge for the selected tenant', async () => {
        vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-29T11:00:00Z'));
        try {
            const row = {
                id: 'portal-request',
                newapi_request_id: 'native-request',
                created_at: new Date('2026-11-29T10:00:00Z'),
                user_label: 'alice@example.test',
                model: 'video',
                reserved_cny: decimal(2),
            };
            const where = {
                tenant_id: 'partner-a',
                created_at: { lt: new Date('2026-11-29T10:58:00Z') },
                OR: [
                    { status: 'pending', newapi_request_id: null },
                    {
                        status: { in: ['accepted', 'rejected', 'task'] },
                        newapi_request_id: { not: null },
                        events: { none: { kind: 'consume' } },
                    },
                ],
            };
            mocks.findRequests.mockResolvedValue([row]);
            mocks.countRequests.mockResolvedValue(26);

            await expect(listUnconfirmedPartnerRequests('partner-a', 2, 25)).resolves.toEqual({
                rows: [row],
                total: 26,
                page: 2,
                pageSize: 25,
            });
            expect(mocks.findRequests).toHaveBeenCalledWith(
                expect.objectContaining({
                    where,
                    skip: 25,
                    take: 25,
                    select: expect.objectContaining({ newapi_request_id: true }),
                }),
            );
            expect(mocks.countRequests).toHaveBeenCalledWith({ where });
        } finally {
            vi.mocked(Date.now).mockRestore();
        }
    });
});
