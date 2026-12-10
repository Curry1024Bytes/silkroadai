import { Prisma, type Order } from '@prisma/client';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { ORDER_STATUS } from '@/lib/constants';
import { generateRechargeCode } from './code-gen';
import { OrderError } from './errors';
import { isPublicPartnerActivationEnabled } from './partner-activation-access';
import {
    isPartnerFundingOrder,
    PARTNER_ACTIVATION_AMOUNT,
    PARTNER_ACTIVATION_OPEN_STATUSES,
    PARTNER_OFFLINE_PAYMENT,
} from './partner-types';

export function isPartnerApplicant(user: { tenant_id: string | null; role: string; status: string }) {
    return (
        (user.tenant_id ?? PLATFORM_TENANT_ID) === PLATFORM_TENANT_ID &&
        user.role === 'customer' &&
        user.status === 'active'
    );
}

export async function lockFundingUser(tx: Prisma.TransactionClient, userId: string) {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    return tx.user.findUnique({
        where: { id: userId },
        select: { tenant_id: true, role: true, status: true, email: true, nickname: true },
    });
}

type FundingUser = NonNullable<Awaited<ReturnType<typeof lockFundingUser>>>;

async function creditPartnerFunding(
    tx: Prisma.TransactionClient,
    order: Order,
    userId: string,
    user: FundingUser,
    operator: string,
) {
    if (user.status !== 'active') throw new OrderError('USER_INACTIVE', '申请人账户不可用', 409);

    let tenantId: string;
    if (order.orderType === 'partner_activation') {
        if (!order.amount.equals(PARTNER_ACTIVATION_AMOUNT)) {
            throw new OrderError('INVALID_ACTIVATION_AMOUNT', '代理开通金额必须为 ¥2,000', 400);
        }
        if (!isPartnerApplicant(user)) {
            throw new OrderError('PARTNER_ALREADY_ACTIVATED', '申请人已开通代理或账号已变更，请核对已收款订单', 409);
        }
        const tenant = await tx.tenant.create({
            data: {
                slug: `partner-${userId}`,
                brand_name: `${order.userName || 'LLmRoute'} 代理站`,
                partner_owner_id: userId,
                partner_price_sync_pending: true,
                signup_enabled: false,
            },
            select: { id: true },
        });
        tenantId = tenant.id;
        await tx.user.update({ where: { id: userId }, data: { tenant_id: tenantId, role: 'staff' } });
    } else {
        const tenant = await tx.tenant.findUnique({ where: { partner_owner_id: userId } });
        if (!tenant || tenant.id !== order.tenant_id || tenant.id !== user.tenant_id) {
            throw new OrderError('INVALID_PARTNER', '代理运营余额订单的所属代理已变更', 409);
        }
        tenantId = tenant.id;
    }

    const updated = await tx.tenant.update({
        where: { id: tenantId },
        data: { prepaid_balance_cny: { increment: order.amount } },
        select: { prepaid_balance_cny: true },
    });
    await tx.user.updateMany({
        where: { id: userId, balance_alert_last_sent_at: { not: null } },
        data: { balance_alert_last_sent_at: null },
    });
    await tx.auditLog.create({
        data: {
            orderId: order.id,
            action: order.orderType === 'partner_activation' ? 'PARTNER_ACTIVATED' : 'PARTNER_BALANCE_FUNDED',
            detail: JSON.stringify({
                tenant_id: tenantId,
                user_id: userId,
                amount: order.amount.toString(),
                before: updated.prepaid_balance_cny.minus(order.amount).toString(),
                after: updated.prepaid_balance_cny.toString(),
            }),
            operator,
        },
    });
    await tx.order.update({
        where: { id: order.id },
        data: {
            tenant_id: tenantId,
            status: ORDER_STATUS.COMPLETED,
            completedAt: new Date(),
            failedAt: null,
            failedReason: null,
        },
    });
    return tenantId;
}

/** A personal order already issued before activation remains payable after the buyer becomes an owner. */
export async function creditLegacyPartnerOwnerRecharge(order: Order, userId: string): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
        const user = await lockFundingUser(tx, userId);
        if (!user || user.role !== 'staff' || !user.tenant_id) return false;
        const owned = await tx.tenant.findUnique({ where: { partner_owner_id: userId }, select: { id: true } });
        if (owned?.id !== user.tenant_id) return false;
        const updated = await tx.order.update({
            where: { id: order.id, status: ORDER_STATUS.RECHARGING },
            data: { orderType: 'partner_balance', tenant_id: owned.id },
        });
        await creditPartnerFunding(tx, updated, userId, user, 'system');
        return true;
    });
}

export async function executePartnerFunding(orderId: string): Promise<void> {
    const activation = await prisma.$transaction(async (tx) => {
        const order = await tx.order.findUnique({ where: { id: orderId } });
        if (!order?.user_id || !isPartnerFundingOrder(order.orderType)) {
            throw new OrderError('INVALID_ORDER', '代理订单无效', 400);
        }
        if (order.status === ORDER_STATUS.COMPLETED) return;

        const claim = await tx.order.updateMany({
            where: {
                id: orderId,
                status: { in: [ORDER_STATUS.PAID, ORDER_STATUS.FAILED] },
                paidAt: { not: null },
            },
            data: { status: ORDER_STATUS.RECHARGING },
        });
        if (!claim.count) {
            const current = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } });
            if (current.status === ORDER_STATUS.COMPLETED) return;
            throw new OrderError('INVALID_STATUS', '代理订单尚未确认付款', 409);
        }

        const user = await lockFundingUser(tx, order.user_id);
        if (!user) throw new OrderError('USER_INACTIVE', '申请人账户不可用', 409);
        const tenantId = await creditPartnerFunding(tx, order, order.user_id, user, 'system');
        return order.orderType === 'partner_activation' ? { userId: order.user_id, tenantId } : undefined;
    });
    if (activation) await finishPartnerActivation(activation.userId, activation.tenantId, 'system:activation');
}

export async function activatePartnerOffline(userId: string, operator: string) {
    const result = await prisma.$transaction(async (tx) => {
        // Legacy offline applications are locked in the same order as payment fulfillment.
        const [legacy] = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM orders
            WHERE user_id = ${userId}::uuid AND order_type = 'partner_activation'
                AND payment_type = ${PARTNER_OFFLINE_PAYMENT} AND status = 'PENDING' AND paid_at IS NULL
            FOR UPDATE
        `;
        const user = await lockFundingUser(tx, userId);
        if (!user) throw new OrderError('USER_NOT_FOUND', '客户不存在', 404);
        const owned = await tx.tenant.findUnique({ where: { partner_owner_id: userId }, select: { id: true } });
        if (owned && owned.id === user.tenant_id) return { tenantId: owned.id, alreadyActivated: true };
        if (owned || !isPartnerApplicant(user)) {
            throw new OrderError('PARTNER_ACTIVATION_UNAVAILABLE', '当前账号无法设为代理', 409);
        }
        const other = await tx.order.findFirst({
            where: {
                user_id: userId,
                orderType: 'partner_activation',
                status: { in: [...PARTNER_ACTIVATION_OPEN_STATUSES] },
                ...(legacy && { id: { not: legacy.id } }),
            },
            select: { id: true },
        });
        if (other) throw new OrderError('ACTIVATION_IN_PROGRESS', '该客户已有待处理开通订单，请先核对原订单', 409);
        if (!legacy && !(await isPublicPartnerActivationEnabled(tx))) {
            throw new OrderError('PARTNER_ACTIVATION_UNAVAILABLE', '白标代理暂未开放新开通', 403);
        }

        const paidAt = new Date();
        const amount = new Prisma.Decimal(PARTNER_ACTIVATION_AMOUNT);
        const order = legacy
            ? await tx.order.update({
                  where: { id: legacy.id },
                  data: { status: ORDER_STATUS.PAID, paidAt },
              })
            : await tx.order.create({
                  data: {
                      user_id: userId,
                      userEmail: user.email,
                      userName: user.nickname || user.email.split('@')[0],
                      tenant_id: PLATFORM_TENANT_ID,
                      amount,
                      payAmount: amount,
                      orderType: 'partner_activation',
                      paymentType: PARTNER_OFFLINE_PAYMENT,
                      rechargeCode: generateRechargeCode(userId),
                      status: ORDER_STATUS.PAID,
                      paidAt,
                      expiresAt: paidAt,
                  },
              });
        await tx.auditLog.create({
            data: {
                orderId: order.id,
                action: 'ORDER_PAID',
                detail: JSON.stringify({ source: 'admin_offline_activation', paid_amount: amount.toString() }),
                operator,
            },
        });
        const tenantId = await creditPartnerFunding(tx, order, userId, user, operator);
        return { tenantId, alreadyActivated: false };
    });
    if (!result.alreadyActivated) await finishPartnerActivation(userId, result.tenantId, operator);
    return result;
}

async function finishPartnerActivation(userId: string, tenantId: string, operator: string) {
    try {
        const { transferPartnerOwnerBalance } = await import('@/lib/partner/owner-balance-transfer');
        await transferPartnerOwnerBalance(userId, operator);
    } catch (error) {
        console.warn('[partner-funding] owner balance consolidation pending', {
            userId,
            kind: error instanceof Error ? error.name : 'unknown',
        });
    }
    try {
        const { resyncPartnerPricing } = await import('@/lib/partner/pricing-sync');
        await resyncPartnerPricing(tenantId);
    } catch (error) {
        console.warn('[partner-funding] inherited wholesale price synchronization pending', {
            tenantId,
            kind: error instanceof Error ? error.name : 'unknown',
        });
    }
}

/** Verified payments are recorded even when they arrive after local expiry or cancellation. */
export async function confirmPartnerFunding(input: {
    orderId: string;
    tradeNo?: string;
    paidAmount: Prisma.Decimal;
    operator: string;
    offline?: boolean;
}): Promise<void> {
    const order = await prisma.order.findUnique({ where: { id: input.orderId } });
    if (
        !order ||
        !isPartnerFundingOrder(order.orderType) ||
        (order.paymentType === PARTNER_OFFLINE_PAYMENT) !== Boolean(input.offline) ||
        (input.offline && order.orderType !== 'partner_activation')
    ) {
        throw new OrderError('INVALID_ORDER', '代理订单或收款方式无效', 400);
    }
    const expected = order.payAmount ?? order.amount;
    if (!input.paidAmount.equals(expected)) {
        await prisma.auditLog.create({
            data: {
                orderId: order.id,
                action: 'PAYMENT_AMOUNT_MISMATCH',
                detail: JSON.stringify({
                    expected: expected.toString(),
                    paid: input.paidAmount.toString(),
                    tradeNo: input.tradeNo,
                }),
                operator: input.operator,
            },
        });
        throw new OrderError('PAYMENT_AMOUNT_MISMATCH', '收款金额与代理订单应收金额不符', 400);
    }

    try {
        await prisma.$transaction(async (tx) => {
            const allowed = input.offline
                ? [ORDER_STATUS.PENDING]
                : [ORDER_STATUS.PENDING, ORDER_STATUS.EXPIRED, ORDER_STATUS.CANCELLED];
            const payment = await tx.order.updateMany({
                where: { id: order.id, status: { in: allowed } },
                data: { status: ORDER_STATUS.PAID, paidAt: new Date(), paymentTradeNo: input.tradeNo },
            });
            if (!payment.count) {
                const current = await tx.order.findUniqueOrThrow({
                    where: { id: order.id },
                    select: { paidAt: true, paymentTradeNo: true },
                });
                if (current.paidAt && current.paymentTradeNo === input.tradeNo) return;
                if (current.paidAt) {
                    throw new OrderError('PAYMENT_REFERENCE_MISMATCH', '该订单已有其他收款记录，请人工核对', 409);
                }
                throw new OrderError('INVALID_STATUS', '代理订单已关闭，请生成新的申请订单', 409);
            }
            await tx.auditLog.create({
                data: {
                    orderId: order.id,
                    action: 'ORDER_PAID',
                    detail: JSON.stringify({ trade_no: input.tradeNo, paid_amount: input.paidAmount.toString() }),
                    operator: input.operator,
                },
            });
        });
    } catch (error) {
        if (input.offline && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            throw new OrderError('PAYMENT_REFERENCE_REUSED', '此收款凭证已用于其他代理申请', 409);
        }
        throw error;
    }

    try {
        await executePartnerFunding(order.id);
    } catch (error) {
        await prisma.order.updateMany({
            where: { id: order.id, status: { in: [ORDER_STATUS.PAID, ORDER_STATUS.FAILED] } },
            data: {
                status: ORDER_STATUS.FAILED,
                failedAt: new Date(),
                failedReason: error instanceof OrderError ? error.message : '代理款项待人工复核，可重试入账',
            },
        });
        throw error;
    }
}
