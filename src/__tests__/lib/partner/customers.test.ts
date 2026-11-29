import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getPartnerCustomerRecharges, listPartnerCustomers } from '@/lib/partner/customers';

const mocks = vi.hoisted(() => ({
    findUser: vi.fn(),
    listUsers: vi.fn(),
    countUsers: vi.fn(),
    listRecharges: vi.fn(),
    countRecharges: vi.fn(),
    getQuota: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        user: { findFirst: mocks.findUser, findMany: mocks.listUsers, count: mocks.countUsers },
        rechargeLog: { findMany: mocks.listRecharges, count: mocks.countRecharges },
    },
}));
vi.mock('@/lib/newapi/quota-cache', () => ({ getQuotaWithCache: mocks.getQuota }));
vi.mock('@/lib/newapi/quota-units', () => ({ quotaToCny: (quota: number) => quota / 500000 }));

const customerId = '11111111-2222-3333-4444-555555555555';

beforeEach(() => {
    vi.resetAllMocks();
});

describe('partner customers', () => {
    it('pages customers in the tenant and reads the actual ledger or quota balance', async () => {
        mocks.listUsers.mockResolvedValue([
            { id: customerId, billing_mode: 'portal', account: { balance_cny: '6.20' } },
            { id: 'native-billing', billing_mode: 'newapi', newapi_user_id: 1, account: null },
        ]);
        mocks.countUsers.mockResolvedValue(3);
        mocks.getQuota.mockResolvedValue({ remain_quota: 1250000, source: 'fallback' });

        await expect(listPartnerCustomers('partner-a', 2, 2)).resolves.toMatchObject({
            users: [
                { id: customerId, balanceCny: 6.2, stale: false },
                { id: 'native-billing', balanceCny: 2.5, stale: true },
            ],
            total: 3,
            page: 2,
        });
        const where = { tenant_id: 'partner-a', role: 'customer' };
        expect(mocks.listUsers).toHaveBeenCalledWith(expect.objectContaining({ where, skip: 2, take: 2 }));
        expect(mocks.countUsers).toHaveBeenCalledWith({ where });
        expect(mocks.getQuota).toHaveBeenCalledExactlyOnceWith('native-billing');
    });

    it('returns only confirmed customer top-ups and permits historical orders without a tenant snapshot', async () => {
        mocks.findUser.mockResolvedValue({ email: 'customer@example.com' });
        mocks.listRecharges.mockResolvedValue([{ id: 9, amount: 10 }]);
        mocks.countRecharges.mockResolvedValue(1);

        const result = await getPartnerCustomerRecharges('partner-a', customerId, 1, 20);
        const user = { id: customerId, tenant_id: 'partner-a', role: 'customer' };
        const where = {
            user,
            source: 'payment',
            newapi_quota_added: { not: null },
            order: { orderType: 'balance', OR: [{ tenant_id: 'partner-a' }, { tenant_id: null }] },
        };
        expect(mocks.findUser).toHaveBeenCalledWith(expect.objectContaining({ where: user }));
        expect(mocks.listRecharges).toHaveBeenCalledWith(expect.objectContaining({ where }));
        expect(mocks.countRecharges).toHaveBeenCalledWith({ where });
        expect(result).toMatchObject({ recharges: [{ id: 9, amount: 10 }], total: 1 });
    });

    it('does not expose a recharge lookup for a customer outside the tenant', async () => {
        mocks.findUser.mockResolvedValue(null);
        await expect(getPartnerCustomerRecharges('partner-b', customerId, 1, 20)).resolves.toBeNull();
        expect(mocks.listRecharges).not.toHaveBeenCalled();
    });
});
