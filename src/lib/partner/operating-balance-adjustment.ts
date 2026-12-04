import 'server-only';

import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { isPartnerTenant } from './group';

// Match DECIMAL(24, 8) without rounding larger balances through Decimal's default precision.
const Money = Prisma.Decimal.clone({ precision: 26 });
const MAX_BALANCE = new Money('9999999999999999.99999999');
const balanceSelect = {
    prepaid_balance_cny: true,
    partner_reserved_cny: true,
} satisfies Prisma.TenantSelect;
const adjustmentSelect = {
    id: true,
    direction: true,
    amount_cny: true,
    before_cny: true,
    after_cny: true,
    reason: true,
    operator: true,
    created_at: true,
} satisfies Prisma.PartnerOperatingBalanceAdjustmentSelect;

export class PartnerOperatingBalanceError extends Error {
    constructor(
        readonly code: string,
        readonly status: number,
        message: string,
    ) {
        super(message);
        this.name = 'PartnerOperatingBalanceError';
    }
}

function partnerNotFound() {
    return new PartnerOperatingBalanceError('not_found', 404, '未找到已开通的代理账户。');
}

type Balance = Prisma.TenantGetPayload<{ select: typeof balanceSelect }>;
type Adjustment = Prisma.PartnerOperatingBalanceAdjustmentGetPayload<{ select: typeof adjustmentSelect }>;

function availableBalance(balance: Balance) {
    return Money.max(0, new Money(balance.prepaid_balance_cny).minus(balance.partner_reserved_cny));
}

function overview(balance: Balance, adjustments: Adjustment[]) {
    return {
        balance_cny: balance.prepaid_balance_cny.toFixed(),
        reserved_cny: balance.partner_reserved_cny.toFixed(),
        available_cny: availableBalance(balance).toFixed(),
        adjustments: adjustments.map((entry) => ({
            ...entry,
            amount_cny: entry.amount_cny.toFixed(),
            before_cny: entry.before_cny.toFixed(),
            after_cny: entry.after_cny.toFixed(),
            created_at: entry.created_at.toISOString(),
        })),
    };
}

function listRecentAdjustments(tx: Prisma.TransactionClient, tenantId: string) {
    return tx.partnerOperatingBalanceAdjustment.findMany({
        where: { tenant_id: tenantId },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: 20,
        select: adjustmentSelect,
    });
}

export async function readPartnerOperatingBalanceAdjustments(tenantId: string) {
    if (!isPartnerTenant(tenantId)) throw partnerNotFound();
    return prisma.$transaction(
        async (tx) => {
            const tenant = await tx.tenant.findFirst({
                where: { id: tenantId, partner_owner_id: { not: null } },
                select: balanceSelect,
            });
            if (!tenant) throw partnerNotFound();
            return overview(tenant, await listRecentAdjustments(tx, tenantId));
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
}

export async function adjustPartnerOperatingBalance(input: {
    tenantId: string;
    requestId: string;
    direction: 'credit' | 'debit';
    amountCny: Prisma.Decimal;
    reason: string;
    operator: string;
}) {
    const { tenantId, requestId, direction, amountCny, reason, operator } = input;
    if (!isPartnerTenant(tenantId)) throw partnerNotFound();
    return prisma.$transaction(
        async (tx) => {
            // Same row used by request reservation, settlement and paid funding. The
            // operation's prior-entry lookup runs after the lock, so a concurrent retry
            // observes the committed audit record before applying any balance change.
            const [balance] = await tx.$queryRaw<Balance[]>`
            SELECT prepaid_balance_cny, partner_reserved_cny
            FROM tenants
            WHERE id = ${tenantId}::uuid AND partner_owner_id IS NOT NULL
            FOR NO KEY UPDATE
        `;
            if (!balance) throw partnerNotFound();

            const existing = await tx.partnerOperatingBalanceAdjustment.findUnique({
                where: { tenant_id_id: { tenant_id: tenantId, id: requestId } },
                select: adjustmentSelect,
            });
            if (existing) {
                if (
                    existing.direction !== direction ||
                    !existing.amount_cny.eq(amountCny) ||
                    existing.reason !== reason ||
                    existing.operator !== operator
                ) {
                    throw new PartnerOperatingBalanceError(
                        'request_conflict',
                        409,
                        '这笔调整的请求编号已使用，请刷新后重试。',
                    );
                }
                return { ...overview(balance, await listRecentAdjustments(tx, tenantId)), replayed: true };
            }

            const debit = direction === 'debit';
            if (debit && amountCny.gt(availableBalance(balance))) {
                throw new PartnerOperatingBalanceError('insufficient_available', 409, '扣减金额超过当前可用运营余额。');
            }
            const before = new Money(balance.prepaid_balance_cny);
            const after = debit ? before.minus(amountCny) : before.plus(amountCny);
            if (after.gt(MAX_BALANCE)) {
                throw new PartnerOperatingBalanceError('balance_limit', 409, '调整后将超出运营余额可记录范围。');
            }

            const updated = await tx.tenant.update({
                where: { id: tenantId },
                data: { prepaid_balance_cny: after },
                select: balanceSelect,
            });
            await tx.partnerOperatingBalanceAdjustment.create({
                data: {
                    tenant_id: tenantId,
                    id: requestId,
                    direction,
                    amount_cny: amountCny,
                    before_cny: before,
                    after_cny: after,
                    reason,
                    operator,
                    created_at: new Date(),
                },
            });
            return overview(updated, await listRecentAdjustments(tx, tenantId));
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
}
