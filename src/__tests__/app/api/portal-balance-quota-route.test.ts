import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { Prisma } from '@prisma/client';

const mockGetCurrentUser = vi.fn();
const mockGetCustomerBalance = vi.fn();
const mockFindTenant = vi.fn();
const mockOperatingSpend = vi.fn();

vi.mock('@/lib/auth/session', () => ({
    getCurrentUser: (...args: unknown[]) => mockGetCurrentUser(...args),
}));
vi.mock('@/lib/billing/customer-balance', () => ({
    getCustomerBalance: (...args: unknown[]) => mockGetCustomerBalance(...args),
}));
vi.mock('@/lib/newapi/quota-units', () => ({
    REAL_USD_TO_CNY: 7.2,
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        tenant: { findUnique: (...args: unknown[]) => mockFindTenant(...args) },
        partnerRequestEvent: { aggregate: (...args: unknown[]) => mockOperatingSpend(...args) },
    },
}));

import { GET } from '@/app/api/portal/balance/quota/route';

const request = () => new NextRequest('https://example.test/api/portal/balance/quota');

beforeEach(() => {
    vi.clearAllMocks();
});

describe('GET /api/portal/balance/quota', () => {
    it('uses the real USD/CNY rate for USD display fields', async () => {
        mockGetCurrentUser.mockResolvedValue({ id: 'portal-user-1' });
        mockGetCustomerBalance.mockResolvedValue({
            balanceCny: 72,
            spentCny: 14.4,
            source: 'newapi',
            stale: false,
            quota: { remain: 36_000_000, used: 7_200_000 },
        });

        const response = await GET(request());
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
            remain_cny: 72,
            used_cny: 14.4,
            remain_usd: 10,
            used_usd: 2,
            remain_quota: 36_000_000,
            used_quota: 7_200_000,
        });
    });

    it('requires a signed-in customer', async () => {
        mockGetCurrentUser.mockResolvedValue(null);
        const response = await GET(request());
        expect(response.status).toBe(401);
        expect(mockGetCustomerBalance).not.toHaveBeenCalled();
    });

    it('exposes available operating funds to the owner without using personal quota', async () => {
        mockGetCurrentUser.mockResolvedValue({ id: 'owner', role: 'staff', tenant_id: 'partner-tenant' });
        mockFindTenant.mockResolvedValue({
            partner_owner_id: 'owner',
            prepaid_balance_cny: new Prisma.Decimal('2003.18'),
            partner_reserved_cny: new Prisma.Decimal('0.18'),
            status: 'active',
        });
        mockOperatingSpend.mockResolvedValue({ _sum: { wholesale_cny: new Prisma.Decimal(14) } });

        const response = await GET(request());
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
            remain_cny: 2003,
            used_cny: 14,
            remain_quota: 0,
            used_quota: 0,
            source: 'partner',
        });
        expect(mockOperatingSpend).toHaveBeenCalledWith({
            where: { request: { tenant_id: 'partner-tenant' } },
            _sum: { wholesale_cny: true },
        });
        expect(mockGetCustomerBalance).not.toHaveBeenCalled();
    });
});
