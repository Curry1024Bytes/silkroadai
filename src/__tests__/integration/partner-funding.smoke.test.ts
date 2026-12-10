import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { activatePartnerOffline, confirmPartnerFunding } from '@/lib/order/partner-funding';
import { WHITE_LABEL_SETTING } from '@/lib/partner-programs';

const syncPricing = vi.hoisted(() => vi.fn());
vi.mock('@/lib/partner/pricing-sync', () => ({ resyncPartnerPricing: syncPricing }));

const ids: string[] = [];

async function applicant() {
    const id = randomUUID();
    const user = await prisma.user.create({ data: { id, email: `${id}@funding.test`, tenant_id: PLATFORM_TENANT_ID } });
    ids.push(user.id);
    return user;
}

async function order(userId: string, options: { offline?: boolean; expired?: boolean; tenantId?: string } = {}) {
    return prisma.order.create({
        data: {
            user_id: userId,
            userName: 'Funding fixture',
            tenant_id: options.tenantId ?? PLATFORM_TENANT_ID,
            amount: new Prisma.Decimal(options.tenantId ? 20 : 2000),
            orderType: options.tenantId ? 'partner_balance' : 'partner_activation',
            paymentType: options.offline ? 'partner_offline' : 'alipay',
            rechargeCode: randomUUID(),
            status: options.expired ? 'EXPIRED' : 'PENDING',
            expiresAt: new Date(Date.now() + 60_000),
        },
    });
}

function confirm(orderId: string, tradeNo: string, amount: number, offline = false) {
    return confirmPartnerFunding({
        orderId,
        tradeNo,
        paidAmount: new Prisma.Decimal(amount),
        offline,
        operator: 'test',
    });
}

describe.skipIf(process.env.PARTNER_FUNDING_DB_SMOKE !== 'isolated')('partner order PostgreSQL transactions', () => {
    beforeAll(() => {
        vi.stubEnv('PARTNER_ACTIVATION_ENABLED', 'true');
        syncPricing.mockImplementation(async (tenantId: string) => {
            await prisma.tenant.update({ where: { id: tenantId }, data: { partner_price_sync_pending: false } });
            return true;
        });
    });

    afterAll(async () => {
        vi.unstubAllEnvs();
        await prisma.partnerOwnerBalanceTransfer.deleteMany({ where: { owner_id: { in: ids } } });
        const orders = await prisma.order.findMany({ where: { user_id: { in: ids } }, select: { id: true } });
        await prisma.auditLog.deleteMany({ where: { orderId: { in: orders.map(({ id }) => id) } } });
        await prisma.order.deleteMany({ where: { user_id: { in: ids } } });
        await prisma.user.updateMany({ where: { id: { in: ids } }, data: { tenant_id: PLATFORM_TENANT_ID } });
        await prisma.tenant.deleteMany({ where: { partner_owner_id: { in: ids } } });
        await prisma.user.deleteMany({ where: { id: { in: ids } } });
        await prisma.$disconnect();
    });

    it('credits one activation and one top-up across concurrent delivery', async () => {
        const user = await applicant();
        const activation = await order(user.id);
        const tradeNo = randomUUID();
        await expect(confirm(activation.id, tradeNo, 1999.99)).rejects.toMatchObject({
            code: 'PAYMENT_AMOUNT_MISMATCH',
        });
        await Promise.all(Array.from({ length: 5 }, () => confirm(activation.id, tradeNo, 2000)));
        const tenant = await prisma.tenant.findUniqueOrThrow({ where: { partner_owner_id: user.id } });
        expect(tenant.prepaid_balance_cny.toNumber()).toBe(2000);
        expect(tenant.signup_enabled).toBe(false);
        expect(tenant.partner_wholesale_tier).toBe('A');
        expect(tenant.partner_price_sync_pending).toBe(false);
        expect(syncPricing.mock.calls.filter(([id]) => id === tenant.id)).toHaveLength(1);
        expect(await prisma.user.findUnique({ where: { id: user.id } })).toMatchObject({
            tenant_id: tenant.id,
            role: 'staff',
        });
        expect(await prisma.order.findUnique({ where: { id: activation.id } })).toMatchObject({
            tenant_id: tenant.id,
            status: 'COMPLETED',
        });
        expect(await prisma.auditLog.count({ where: { orderId: activation.id, action: 'PARTNER_ACTIVATED' } })).toBe(1);

        const topup = await order(user.id, { tenantId: tenant.id });
        await prisma.tenant.update({ where: { id: tenant.id }, data: { signup_enabled: true } });
        const topupRef = randomUUID();
        await Promise.all(Array.from({ length: 5 }, () => confirm(topup.id, topupRef, 20)));
        const funded = await prisma.tenant.findUniqueOrThrow({ where: { id: tenant.id } });
        expect(funded.prepaid_balance_cny.toNumber()).toBe(2020);
        expect(funded.signup_enabled).toBe(true);
        expect(await prisma.auditLog.count({ where: { orderId: topup.id, action: 'PARTNER_BALANCE_FUNDED' } })).toBe(1);
        expect(await prisma.rechargeLog.count({ where: { user_id: user.id } })).toBe(0);
    });

    it('records paid expired duplicates for review and deduplicates offline references', async () => {
        const user = await applicant();
        const expired = await order(user.id, { expired: true });
        const offline = await order(user.id, { offline: true });
        const offlineRef = randomUUID();
        await expect(confirm(offline.id, offlineRef, 2000)).rejects.toMatchObject({ code: 'INVALID_ORDER' });
        await Promise.all([confirm(offline.id, offlineRef, 2000, true), confirm(offline.id, offlineRef, 2000, true)]);
        await expect(confirm(expired.id, randomUUID(), 2000)).rejects.toMatchObject({
            code: 'PARTNER_ALREADY_ACTIVATED',
        });
        expect(await prisma.order.findUnique({ where: { id: expired.id } })).toMatchObject({
            status: 'FAILED',
            paidAt: expect.any(Date),
        });
        expect(
            (await prisma.tenant.findUnique({ where: { partner_owner_id: user.id } }))?.prepaid_balance_cny.toNumber(),
        ).toBe(2000);

        const other = await applicant();
        const otherOrder = await order(other.id, { offline: true });
        await expect(confirm(otherOrder.id, offlineRef, 2000, true)).rejects.toMatchObject({
            code: 'PAYMENT_REFERENCE_REUSED',
        });
        expect(await prisma.order.findUnique({ where: { id: otherOrder.id } })).toMatchObject({
            status: 'PENDING',
            paidAt: null,
        });
    });

    it('activates and credits an account once across concurrent admin clicks', async () => {
        const user = await applicant();
        const operator = 'admin:fixture';
        const activations = await Promise.all(
            Array.from({ length: 5 }, () => activatePartnerOffline(user.id, operator)),
        );
        const tenant = await prisma.tenant.findUniqueOrThrow({ where: { partner_owner_id: user.id } });
        expect(activations.every((result) => result.tenantId === tenant.id)).toBe(true);
        expect(activations.filter((result) => !result.alreadyActivated)).toHaveLength(1);
        expect(tenant.prepaid_balance_cny.toNumber()).toBe(2000);
        expect(tenant.partner_wholesale_tier).toBe('A');
        expect(tenant.partner_price_sync_pending).toBe(false);
        expect(syncPricing.mock.calls.filter(([id]) => id === tenant.id)).toHaveLength(1);
        expect(await prisma.user.findUnique({ where: { id: user.id } })).toMatchObject({
            role: 'staff',
            tenant_id: tenant.id,
        });
        const orders = await prisma.order.findMany({ where: { user_id: user.id }, include: { auditLogs: true } });
        expect(orders).toHaveLength(1);
        expect(orders[0]).toMatchObject({
            userEmail: user.email,
            orderType: 'partner_activation',
            paymentType: 'partner_offline',
            status: 'COMPLETED',
            paidAt: expect.any(Date),
            paymentTradeNo: null,
        });
        expect(orders[0].amount.toNumber()).toBe(2000);
        expect(orders[0].auditLogs).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ action: 'ORDER_PAID', operator }),
                expect.objectContaining({ action: 'PARTNER_ACTIVATED', operator }),
            ]),
        );
    });

    it('keeps a newly activated Tier A partner pending when inherited prices cannot be synchronized', async () => {
        const user = await applicant();
        syncPricing.mockRejectedValueOnce(new Error('new-api unavailable'));

        const result = await activatePartnerOffline(user.id, 'admin:fixture');

        expect(result.alreadyActivated).toBe(false);
        const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: result.tenantId } });
        expect(tenant).toMatchObject({ partner_wholesale_tier: 'A', partner_price_sync_pending: true });
        expect(tenant.prepaid_balance_cny.toNumber()).toBe(2000);
        expect(syncPricing).toHaveBeenLastCalledWith(tenant.id);
        expect(await prisma.order.findFirstOrThrow({ where: { user_id: user.id } })).toMatchObject({
            status: 'COMPLETED',
            tenant_id: tenant.id,
        });
    });

    it('reuses a pending offline application and leaves a pending online order untouched', async () => {
        const user = await applicant();
        const offline = await order(user.id, { offline: true });
        const results = await Promise.all([
            activatePartnerOffline(user.id, 'admin:fixture'),
            activatePartnerOffline(user.id, 'admin:fixture'),
        ]);
        expect(results.filter((result) => !result.alreadyActivated)).toHaveLength(1);
        expect(await prisma.order.count({ where: { user_id: user.id } })).toBe(1);
        expect(await prisma.order.findUnique({ where: { id: offline.id } })).toMatchObject({ status: 'COMPLETED' });

        const other = await applicant();
        const online = await order(other.id);
        await expect(activatePartnerOffline(other.id, 'admin:fixture')).rejects.toMatchObject({
            code: 'ACTIVATION_IN_PROGRESS',
        });
        expect(await prisma.order.findUnique({ where: { id: online.id } })).toMatchObject({ status: 'PENDING' });
        expect(await prisma.tenant.findUnique({ where: { partner_owner_id: other.id } })).toBeNull();
    });

    it('rejects a disabled platform customer', async () => {
        const user = await applicant();
        await prisma.user.update({ where: { id: user.id }, data: { status: 'disabled' } });
        await expect(activatePartnerOffline(user.id, 'admin:fixture')).rejects.toMatchObject({
            code: 'PARTNER_ACTIVATION_UNAVAILABLE',
        });
        expect(await prisma.order.count({ where: { user_id: user.id } })).toBe(0);
    });

    it('pauses new manual activations while letting existing online and offline orders complete', async () => {
        const newApplicant = await applicant();
        const offlineApplicant = await applicant();
        const onlineApplicant = await applicant();
        await order(offlineApplicant.id, { offline: true });
        const online = await order(onlineApplicant.id);

        const prior = await prisma.systemConfig.findUnique({ where: { key: WHITE_LABEL_SETTING } });
        await prisma.systemConfig.upsert({
            where: { key: WHITE_LABEL_SETTING },
            create: { key: WHITE_LABEL_SETTING, value: 'false' },
            update: { value: 'false' },
        });
        try {
            await expect(activatePartnerOffline(newApplicant.id, 'admin:fixture')).rejects.toMatchObject({
                code: 'PARTNER_ACTIVATION_UNAVAILABLE',
                statusCode: 403,
            });
            expect(await prisma.order.count({ where: { user_id: newApplicant.id } })).toBe(0);
            const offline = await activatePartnerOffline(offlineApplicant.id, 'admin:fixture');
            expect(offline.alreadyActivated).toBe(false);
            await confirm(online.id, randomUUID(), 2000);
            expect(await prisma.order.findUnique({ where: { id: online.id } })).toMatchObject({ status: 'COMPLETED' });
        } finally {
            if (prior) {
                await prisma.systemConfig.update({ where: { key: WHITE_LABEL_SETTING }, data: { value: prior.value } });
            } else {
                await prisma.systemConfig.delete({ where: { key: WHITE_LABEL_SETTING } });
            }
        }
    });
});
