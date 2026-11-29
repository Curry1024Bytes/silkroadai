import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { afterAll, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { confirmPartnerFunding } from '@/lib/order/partner-funding';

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
    afterAll(async () => {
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
        const topupRef = randomUUID();
        await Promise.all(Array.from({ length: 5 }, () => confirm(topup.id, topupRef, 20)));
        const funded = await prisma.tenant.findUniqueOrThrow({ where: { id: tenant.id } });
        expect(funded.prepaid_balance_cny.toNumber()).toBe(2020);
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
});
