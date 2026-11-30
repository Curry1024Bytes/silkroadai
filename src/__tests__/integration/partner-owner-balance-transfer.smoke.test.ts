import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { transferPartnerOwnerBalance } from '@/lib/partner/owner-balance-transfer';

const upstream = vi.hoisted(() => ({
    getUser: vi.fn(),
    debitQuotaForPartnerTransfer: vi.fn(),
    hasPendingPartnerLegacyTasks: vi.fn(),
}));

vi.mock('@/lib/newapi/client', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/newapi/client')>()),
    ...upstream,
}));

vi.mock('@/lib/newapi/quota-units', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/newapi/quota-units')>()),
    USD_TO_CNY_RATE: 1,
    QUOTA_PER_USD: 500_000,
}));

const owners: string[] = [];
const tenants: string[] = [];

async function fixture(billing_mode: 'newapi' | 'portal' = 'newapi') {
    const ownerId = randomUUID();
    const tenantId = randomUUID();
    const newApiUserId = randomInt(100_000, 2_000_000_000);
    const username = `balance_${ownerId.slice(0, 8)}`;
    await prisma.$transaction(async (tx) => {
        await tx.tenant.create({
            data: { id: tenantId, slug: tenantId, brand_name: 'Test', prepaid_balance_cny: 2000 },
        });
        await tx.user.create({
            data: {
                id: ownerId,
                email: `${ownerId}@example.test`,
                tenant_id: tenantId,
                role: 'staff',
                status: 'active',
                billing_mode,
                newapi_user_id: newApiUserId,
                newapi_username: username,
            },
        });
        await tx.tenant.update({ where: { id: tenantId }, data: { partner_owner_id: ownerId } });
    });
    tenants.push(tenantId);
    owners.push(ownerId);
    const remote = { id: newApiUserId, username, role: 1, quota: 1_591_234 };
    upstream.getUser.mockImplementation(async () => ({ ...remote }));
    upstream.debitQuotaForPartnerTransfer.mockImplementation(async (_id, amount: number) => {
        remote.quota -= amount;
    });
    return { ownerId, tenantId, newApiUserId, remote };
}

const getTransfer = (tenantId: string) =>
    prisma.partnerOwnerBalanceTransfer.findUnique({ where: { tenant_id: tenantId } });
const getTenant = (tenantId: string) => prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });

describe.skipIf(process.env.PARTNER_FUNDING_DB_SMOKE !== 'isolated')('owner balance transfer', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        upstream.hasPendingPartnerLegacyTasks.mockResolvedValue(false);
    });

    afterAll(async () => {
        await prisma.partnerOwnerBalanceTransfer.deleteMany({ where: { tenant_id: { in: tenants } } });
        await prisma.order.deleteMany({ where: { user_id: { in: owners } } });
        await prisma.tenant.updateMany({ where: { id: { in: tenants } }, data: { partner_owner_id: null } });
        await prisma.user.deleteMany({ where: { id: { in: owners } } });
        await prisma.tenant.deleteMany({ where: { id: { in: tenants } } });
    });

    it('drains the exact raw balance and credits the tenant once across concurrent requests', async () => {
        const { ownerId, tenantId, newApiUserId, remote } = await fixture();
        await prisma.user.update({
            where: { id: ownerId },
            data: {
                newapi_quota_cache: BigInt(remote.quota),
                newapi_used_quota_cache: 1n,
                newapi_cached_at: new Date(),
            },
        });

        const results = await Promise.all(
            Array.from({ length: 5 }, () => transferPartnerOwnerBalance(ownerId, 'admin:fixture')),
        );

        expect(upstream.debitQuotaForPartnerTransfer).toHaveBeenCalledExactlyOnceWith(newApiUserId, 1_591_234);
        expect(remote.quota).toBe(0);
        expect(results.every((result) => result.status === 'completed')).toBe(true);
        const transfer = await getTransfer(tenantId);
        expect(transfer?.source_quota).toBe(1_591_234n);
        expect(transfer?.amount_cny.toString()).toBe('3.182468');
        expect(transfer?.operating_balance_after_cny?.toString()).toBe('2003.182468');
        expect((await getTenant(tenantId)).prepaid_balance_cny.toString()).toBe('2003.182468');
        expect(
            await prisma.user.findUnique({
                where: { id: ownerId },
                select: { newapi_quota_cache: true, newapi_cached_at: true },
            }),
        ).toEqual({ newapi_quota_cache: null, newapi_cached_at: null });
    });

    it('retains a durable review record when a committed debit loses its acknowledgement', async () => {
        const { ownerId, tenantId, remote } = await fixture();
        upstream.debitQuotaForPartnerTransfer.mockImplementation(async () => {
            remote.quota = 0;
            throw new Error('lost acknowledgement');
        });

        await expect(transferPartnerOwnerBalance(ownerId, 'admin:fixture')).rejects.toMatchObject({ status: 409 });
        await expect(transferPartnerOwnerBalance(ownerId, 'admin:fixture-retry')).rejects.toMatchObject({
            status: 409,
        });

        expect(upstream.debitQuotaForPartnerTransfer).toHaveBeenCalledTimes(1);
        expect((await getTransfer(tenantId))?.status).toBe('debit_pending');
        expect((await getTenant(tenantId)).prepaid_balance_cny.toString()).toBe('2000');
    });

    it('can finish a confirmed debit after the wallet result read failed', async () => {
        const { ownerId, tenantId, remote } = await fixture();
        upstream.getUser.mockResolvedValueOnce({ ...remote }).mockRejectedValueOnce(new Error('read unavailable'));
        await expect(transferPartnerOwnerBalance(ownerId, 'admin:fixture')).rejects.toThrow('read unavailable');
        expect((await getTransfer(tenantId))?.status).toBe('debited');
        expect((await getTenant(tenantId)).prepaid_balance_cny.toString()).toBe('2000');

        const finished = await transferPartnerOwnerBalance(ownerId, 'admin:fixture-retry');
        expect(finished.status).toBe('completed');
        expect(upstream.debitQuotaForPartnerTransfer).toHaveBeenCalledTimes(1);
        expect((await getTenant(tenantId)).prepaid_balance_cny.toString()).toBe('2003.182468');
    });

    it('defers legacy unsettled orders and blocks non-owner accounts before debit', async () => {
        const { ownerId, tenantId } = await fixture();
        const order = await prisma.order.create({
            data: {
                user_id: ownerId,
                tenant_id: tenantId,
                amount: 3,
                rechargeCode: randomUUID(),
                orderType: 'balance',
                status: 'PAID',
                paymentType: 'alipay',
                expiresAt: new Date(),
                paidAt: new Date(),
            },
        });
        await expect(transferPartnerOwnerBalance(ownerId, 'admin:fixture')).rejects.toMatchObject({ status: 409 });
        await prisma.order.update({ where: { id: order.id }, data: { status: 'COMPLETED' } });
        await prisma.tenant.update({ where: { id: tenantId }, data: { partner_owner_id: null } });
        await expect(transferPartnerOwnerBalance(ownerId, 'admin:fixture')).rejects.toMatchObject({ status: 409 });

        expect(upstream.debitQuotaForPartnerTransfer).not.toHaveBeenCalled();
        expect(await getTransfer(tenantId)).toBeNull();
    });

    it('moves a Portal-ledger balance with both postings in the same transaction', async () => {
        const { ownerId, tenantId } = await fixture('portal');
        const prior = await prisma.account.create({
            data: { user_id: ownerId, tenant_id: tenantId, balance_cny: '3.18000001' },
        });
        const result = await transferPartnerOwnerBalance(ownerId, 'admin:fixture');
        expect(result.status).toBe('completed');
        expect(result.amount_cny.toString()).toBe('3.18000001');
        expect(result.operating_balance_after_cny?.toString()).toBe('2003.18000001');
        expect((await prisma.account.findUniqueOrThrow({ where: { id: prior.id } })).balance_cny.toString()).toBe('0');
        expect(await prisma.ledgerEntry.count({ where: { account_id: prior.id, kind: 'migration' } })).toBe(1);
        expect(upstream.getUser).not.toHaveBeenCalled();
        expect(upstream.debitQuotaForPartnerTransfer).not.toHaveBeenCalled();
    });
});
