import { Prisma } from '@prisma/client';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getCurrentUser, readBalance, adjustBalance } = vi.hoisted(() => ({
    getCurrentUser: vi.fn(),
    readBalance: vi.fn(),
    adjustBalance: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser }));
vi.mock('@/lib/partner/operating-balance-adjustment', () => ({
    readPartnerOperatingBalanceAdjustments: readBalance,
    adjustPartnerOperatingBalance: adjustBalance,
}));

import { GET, POST } from '@/app/api/admin/tenants/[id]/operating-balance/route';

const tenantId = 'a04c509d-88f0-4688-bb24-ce2a3ae8848c';
const requestId = 'f12197be-0383-428f-8e12-45c758903c64';
const url = `https://portal.test/api/admin/tenants/${tenantId}/operating-balance`;
const context = { params: Promise.resolve({ id: tenantId }) };
const balance = { balance_cny: '10.00000001', reserved_cny: '2', available_cny: '8.00000001', adjustments: [] };
const payload = { direction: 'credit', amount_cny: '0.00000001', reason: ' 手工补款 ', request_id: requestId };

function adjustment(body: object, headers?: HeadersInit) {
    return new NextRequest(url, { method: 'POST', body: JSON.stringify(body), headers });
}

beforeEach(() => {
    vi.resetAllMocks();
    getCurrentUser.mockResolvedValue({ id: 'operator', role: 'superadmin' });
    readBalance.mockResolvedValue(balance);
    adjustBalance.mockResolvedValue(balance);
});

describe('admin partner operating balance', () => {
    it('only permits superadmins to read or adjust an operating balance', async () => {
        getCurrentUser.mockResolvedValue({ role: 'admin' });
        expect((await GET(new NextRequest(url), context)).status).toBe(401);
        expect((await POST(adjustment(payload), context)).status).toBe(401);
        expect(readBalance).not.toHaveBeenCalled();
        expect(adjustBalance).not.toHaveBeenCalled();
    });

    it('rejects a cross-origin adjustment', async () => {
        const response = await POST(adjustment(payload, { origin: 'https://other.test' }), context);
        expect(response.status).toBe(401);
        expect(adjustBalance).not.toHaveBeenCalled();
    });

    it('passes an exact decimal and authenticated operator to the adjustment service', async () => {
        const read = await GET(new NextRequest(url), context);
        expect(read.headers.get('Cache-Control')).toBe('no-store');
        await expect(read.json()).resolves.toEqual(balance);
        expect(readBalance).toHaveBeenCalledWith(tenantId);

        const response = await POST(adjustment(payload), context);
        expect(response.status).toBe(200);
        expect(adjustBalance).toHaveBeenCalledWith({
            tenantId,
            requestId,
            direction: 'credit',
            amountCny: new Prisma.Decimal('0.00000001'),
            reason: '手工补款',
            operator: 'admin:operator',
        });
    });

    it.each(['0', '-1', '1.123456789', '1e3', '10000000000000000', 1])(
        'rejects unsupported amounts (%s)',
        async (amount_cny) => {
            const response = await POST(adjustment({ ...payload, amount_cny }), context);
            expect(response.status).toBe(400);
            expect(adjustBalance).not.toHaveBeenCalled();
        },
    );
});
