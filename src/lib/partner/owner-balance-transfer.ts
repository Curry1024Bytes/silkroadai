import 'server-only';

import { Prisma, type PartnerOwnerBalanceTransfer } from '@prisma/client';
import { withCustomerProvisioningMutex } from '@/lib/auth/customer-provisioning-queue';
import { applyLedgerEntryInTx } from '@/lib/billing/ledger';
import { ORDER_STATUS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { debitQuotaForPartnerTransfer, getUser, hasPendingPartnerLegacyTasks } from '@/lib/newapi/client';
import { QUOTA_PER_USD, USD_TO_CNY_RATE } from '@/lib/newapi/quota-units';
import { PartnerPricingError } from './errors';
import { isPartnerTenant } from './group';

const ownerSelect = {
    tenant_id: true,
    status: true,
    role: true,
    billing_mode: true,
    newapi_user_id: true,
    newapi_username: true,
    owned_partner_tenant: { select: { id: true, status: true } },
} satisfies Prisma.UserSelect;

const zero = new Prisma.Decimal(0);

function reviewRequired(): never {
    throw new PartnerPricingError('原个人余额的扣款结果待核对，运营余额暂未入账。', 409);
}

async function getEligibleOwner(db: Pick<Prisma.TransactionClient, 'user'>, userId: string) {
    const owner = await db.user.findUnique({ where: { id: userId }, select: ownerSelect });
    const tenantId = owner?.tenant_id;
    if (
        !owner ||
        !isPartnerTenant(tenantId) ||
        owner.role !== 'staff' ||
        owner.status !== 'active' ||
        owner.owned_partner_tenant?.id !== tenantId ||
        owner.owned_partner_tenant.status !== 'active'
    ) {
        throw new PartnerPricingError('只有有效的白标代理所有者可以合并余额。', 409);
    }
    return { ...owner, tenant_id: tenantId };
}

async function assertNoPendingPersonalMoney(db: Prisma.TransactionClient, userId: string) {
    const [order, image, seedance, kling, batch, provisioning] = await Promise.all([
        db.order.findFirst({
            where: {
                user_id: userId,
                orderType: 'balance',
                OR: [
                    { status: { in: [ORDER_STATUS.PAID, ORDER_STATUS.RECHARGING, ORDER_STATUS.REFUNDING] } },
                    { status: ORDER_STATUS.PENDING, expiresAt: { gt: new Date() } },
                    { status: ORDER_STATUS.FAILED, paidAt: { not: null } },
                ],
            },
            select: { id: true },
        }),
        db.imageTask.findFirst({ where: { user_id: userId, status: 'IN_PROGRESS' }, select: { task_id: true } }),
        db.seedanceVideoTask.findFirst({
            where: { user_id: userId, billed: false, status: { not: 'failed' } },
            select: { id: true },
        }),
        db.klingVideoTask.findFirst({
            where: { user_id: userId, billed: false, status: { not: 'failed' } },
            select: { id: true },
        }),
        db.batch.findFirst({
            where: { user_id: userId, status: { notIn: ['completed', 'failed', 'expired', 'cancelled'] } },
            select: { id: true },
        }),
        db.customerProvisioningJob.findFirst({
            where: { user_id: userId, status: { in: ['queued', 'running', 'retry_wait'] } },
            select: { id: true },
        }),
    ]);
    if (order || image || seedance || kling || batch || provisioning) {
        throw new PartnerPricingError('个人账户还有未结清的订单、任务或开户流程，请处理后再合并余额。', 409);
    }
}

function convertQuota(quota: number): Prisma.Decimal {
    if (
        !Number.isSafeInteger(QUOTA_PER_USD) ||
        QUOTA_PER_USD <= 0 ||
        !Number.isFinite(USD_TO_CNY_RATE) ||
        USD_TO_CNY_RATE <= 0
    ) {
        throw new Error('Invalid new-api quota conversion');
    }
    const amount = new Prisma.Decimal(quota).mul(USD_TO_CNY_RATE.toString()).div(QUOTA_PER_USD).toDecimalPlaces(8);
    if (quota > 0 && amount.lte(0)) throw new Error('The balance cannot be represented in the operating ledger');
    return amount;
}

async function creditOperatingBalance(
    tx: Prisma.TransactionClient,
    tenantId: string,
    ownerId: string,
    amount: Prisma.Decimal,
) {
    const wallet = await tx.tenant.update({
        where: { id: tenantId, status: 'active', partner_owner_id: ownerId },
        data: { prepaid_balance_cny: { increment: amount } },
        select: { prepaid_balance_cny: true },
    });
    return wallet.prepaid_balance_cny;
}

async function completeRemoteTransfer(transfer: PartnerOwnerBalanceTransfer, ownerId: string) {
    const owner = await getEligibleOwner(prisma, ownerId);
    if (
        owner.tenant_id !== transfer.tenant_id ||
        owner.billing_mode !== 'newapi' ||
        transfer.newapi_user_id === null ||
        owner.newapi_user_id !== transfer.newapi_user_id
    ) {
        reviewRequired();
    }
    const remote = await getUser(transfer.newapi_user_id);
    if (remote?.id !== owner.newapi_user_id || remote.username !== owner.newapi_username || remote.quota !== 0) {
        reviewRequired();
    }
    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${ownerId}::uuid FOR UPDATE`;
        const lockedOwner = await getEligibleOwner(tx, ownerId);
        if (
            lockedOwner.tenant_id !== transfer.tenant_id ||
            lockedOwner.billing_mode !== 'newapi' ||
            lockedOwner.newapi_user_id !== transfer.newapi_user_id ||
            lockedOwner.newapi_username !== owner.newapi_username
        ) {
            reviewRequired();
        }
        const claimed = await tx.partnerOwnerBalanceTransfer.updateMany({
            where: { tenant_id: transfer.tenant_id, owner_id: ownerId, status: 'debited' },
            data: { status: 'debited' },
        });
        if (!claimed.count) {
            return tx.partnerOwnerBalanceTransfer.findUniqueOrThrow({ where: { tenant_id: transfer.tenant_id } });
        }
        const balanceAfter = await creditOperatingBalance(tx, transfer.tenant_id, ownerId, transfer.amount_cny);
        await tx.user.update({
            where: { id: ownerId },
            data: { newapi_quota_cache: null, newapi_used_quota_cache: null, newapi_cached_at: null },
        });
        return tx.partnerOwnerBalanceTransfer.update({
            where: { tenant_id: transfer.tenant_id },
            data: { status: 'completed', completed_at: new Date(), operating_balance_after_cny: balanceAfter },
        });
    });
}

/** Scope status reads to a tenant which the caller has already authorized. */
export function getPartnerOwnerBalanceTransfer(tenantId: string, ownerId: string) {
    return prisma.partnerOwnerBalanceTransfer.findUnique({
        where: { tenant_id: tenantId, owner_id: ownerId },
        select: { tenant_id: true, status: true, amount_cny: true, created_at: true, completed_at: true },
    });
}

/** Drain one owner's former personal balance. Ambiguous external debits are never replayed. */
export async function transferPartnerOwnerBalance(userId: string, operator: string) {
    return withCustomerProvisioningMutex(userId, async () => {
        const owner = await getEligibleOwner(prisma, userId);
        const tenantId = owner.tenant_id;
        const existing = await prisma.partnerOwnerBalanceTransfer.findUnique({ where: { owner_id: userId } });
        if (existing) {
            if (existing.tenant_id !== tenantId || existing.status === 'debit_pending') reviewRequired();
            if (existing.status === 'completed') return existing;
            return completeRemoteTransfer(existing, userId);
        }

        if (owner.billing_mode !== 'portal' && owner.billing_mode !== 'newapi') reviewRequired();
        if (owner.billing_mode === 'portal' || owner.newapi_user_id === null) {
            return prisma.$transaction(async (tx) => {
                await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
                const lockedOwner = await getEligibleOwner(tx, userId);
                if (
                    lockedOwner.tenant_id !== tenantId ||
                    lockedOwner.billing_mode !== owner.billing_mode ||
                    lockedOwner.newapi_user_id !== owner.newapi_user_id
                ) {
                    throw new PartnerPricingError('原个人账户状态已变更，请重试合并余额。', 409);
                }
                await assertNoPendingPersonalMoney(tx, userId);
                let account = null;
                if (owner.billing_mode === 'portal') {
                    await tx.$queryRaw`SELECT id FROM accounts WHERE user_id = ${userId}::uuid FOR UPDATE`;
                    account = await tx.account.findUnique({
                        where: { user_id: userId },
                        select: { balance_cny: true },
                    });
                }
                const amount = account?.balance_cny ?? zero;
                if (amount.lt(0)) throw new PartnerPricingError('请先结清原个人账户欠款。', 409);
                if (amount.gt(0)) {
                    const debit = await applyLedgerEntryInTx(tx, userId, {
                        kind: 'migration',
                        amount_cny: amount.negated(),
                        ref: `partner-owner-balance:${tenantId}`,
                        note: '个人余额转入白标代理运营余额',
                    });
                    if (!debit.balance_after.isZero()) {
                        throw new PartnerPricingError('原个人账户余额已变更，请重试合并余额。', 409);
                    }
                }
                const balanceAfter = await creditOperatingBalance(tx, tenantId, userId, amount);
                return tx.partnerOwnerBalanceTransfer.create({
                    data: {
                        tenant_id: tenantId,
                        owner_id: userId,
                        operator,
                        amount_cny: amount,
                        operating_balance_after_cny: balanceAfter,
                        status: 'completed',
                        completed_at: new Date(),
                    },
                });
            });
        }

        const newApiUserId = owner.newapi_user_id;
        if (owner.billing_mode !== 'newapi' || !owner.newapi_username) reviewRequired();
        if (await hasPendingPartnerLegacyTasks(newApiUserId)) {
            throw new PartnerPricingError('个人账户还有未完成的模型任务，请等待结算后再合并余额。', 409);
        }
        const remote = await getUser(newApiUserId);
        if (
            remote?.id !== newApiUserId ||
            remote.username !== owner.newapi_username ||
            remote.role !== 1 ||
            !Number.isSafeInteger(remote.quota)
        ) {
            throw new PartnerPricingError('无法核对原个人账户余额。', 503);
        }
        if (remote.quota < 0) throw new PartnerPricingError('请先结清原个人账户欠款。', 409);
        const amount = convertQuota(remote.quota);
        const transfer = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
            const lockedOwner = await getEligibleOwner(tx, userId);
            if (
                lockedOwner.tenant_id !== tenantId ||
                lockedOwner.billing_mode !== 'newapi' ||
                lockedOwner.newapi_user_id !== newApiUserId ||
                lockedOwner.newapi_username !== owner.newapi_username
            ) {
                throw new PartnerPricingError('原个人账户状态已变更，请刷新后重试。', 409);
            }
            await assertNoPendingPersonalMoney(tx, userId);
            const balanceAfter = remote.quota === 0 ? await creditOperatingBalance(tx, tenantId, userId, amount) : null;
            return tx.partnerOwnerBalanceTransfer.create({
                data: {
                    tenant_id: tenantId,
                    owner_id: userId,
                    newapi_user_id: newApiUserId,
                    source_quota: BigInt(remote.quota),
                    amount_cny: amount,
                    operator,
                    status: remote.quota === 0 ? 'completed' : 'debit_pending',
                    completed_at: remote.quota === 0 ? new Date() : null,
                    operating_balance_after_cny: balanceAfter,
                },
            });
        });
        if (remote.quota === 0) return transfer;

        try {
            await debitQuotaForPartnerTransfer(newApiUserId, remote.quota);
        } catch (error) {
            console.warn('[partner-owner-balance] debit result requires review', {
                tenantId,
                error: error instanceof Error ? error.name : 'unknown',
            });
            reviewRequired();
        }
        const debited = await prisma.partnerOwnerBalanceTransfer.update({
            where: { tenant_id: tenantId, status: 'debit_pending' },
            data: { status: 'debited' },
        });
        return completeRemoteTransfer(debited, userId);
    });
}
