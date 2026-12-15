import 'server-only';
import { prisma } from '@/lib/db';
import { getQuotaWithCache } from '@/lib/newapi/quota-cache';
import type { ReportRange } from './report-period';
import { quotaToCny } from '@/lib/newapi/quota-units';

export function partnerPageNumber(raw: string | null | undefined): number {
    const page = Number(raw);
    return Number.isSafeInteger(page) && page > 0 && page <= 1_000_000 ? page : 1;
}

type BalanceUser = {
    id: string;
    billing_mode: string;
    newapi_user_id: number | null;
    account: { balance_cny: { toString(): string } } | null;
};

async function readBalance(user: BalanceUser) {
    if (user.billing_mode === 'portal') return { balanceCny: Number(user.account?.balance_cny ?? 0), stale: false };
    if (user.newapi_user_id == null) return { balanceCny: null, stale: false };
    try {
        const snap = await getQuotaWithCache(user.id);
        return { balanceCny: quotaToCny(snap.remain_quota), stale: snap.source === 'fallback' };
    } catch {
        return { balanceCny: null, stale: false };
    }
}

export async function customerBalances(tenantId: string, ids: string[]) {
    if (!ids.length) return new Map<string, Awaited<ReturnType<typeof readBalance>>>();
    const users = await prisma.user.findMany({
        where: { tenant_id: tenantId, role: 'customer', id: { in: ids } },
        select: { id: true, billing_mode: true, newapi_user_id: true, account: { select: { balance_cny: true } } },
    });
    return new Map(await Promise.all(users.map(async (user) => [user.id, await readBalance(user)] as const)));
}

export async function listPartnerCustomers(tenantId: string, page: number, pageSize: number) {
    const where = { tenant_id: tenantId, role: 'customer' as const };
    const [users, total] = await Promise.all([
        prisma.user.findMany({
            where,
            select: {
                id: true,
                email: true,
                newapi_username: true,
                nickname: true,
                role: true,
                status: true,
                created_at: true,
                newapi_user_id: true,
                billing_mode: true,
                account: { select: { balance_cny: true } },
            },
            orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
            skip: (page - 1) * pageSize,
            take: pageSize,
        }),
        prisma.user.count({ where }),
    ]);

    const rows = await Promise.all(
        users.map(async ({ billing_mode, account, ...user }) => ({
            ...user,
            ...(await readBalance({ ...user, billing_mode, account })),
        })),
    );
    return { users: rows, total, page, pageSize };
}

export async function getPartnerCustomerRecharges(
    tenantId: string,
    customerId: string,
    page: number,
    pageSize: number,
    range?: ReportRange,
) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(customerId)) return null;
    const customerWhere = { id: customerId, tenant_id: tenantId, role: 'customer' as const };
    const customer = await prisma.user.findFirst({ where: customerWhere, select: { email: true } });
    if (!customer) return null;

    // A payment creates an intent row before credit, and confirms it by writing newapi_quota_added.
    const paid = range?.start && range.end ? { gte: range.start, lt: range.end } : null;
    const where = {
        ...(paid && { OR: [{ order: { paidAt: paid } }, { order: { paidAt: null }, created_at: paid }] }),
        user: customerWhere,
        source: 'payment' as const,
        newapi_quota_added: { not: null },
        order: { orderType: 'balance', OR: [{ tenant_id: tenantId }, { tenant_id: null }] },
    };
    const [recharges, total] = await Promise.all([
        prisma.rechargeLog.findMany({
            where,
            select: {
                id: true,
                order_id: true,
                amount: true,
                balance_after: true,
                created_at: true,
                order: { select: { paidAt: true } },
            },
            orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
            skip: (page - 1) * pageSize,
            take: pageSize,
        }),
        prisma.rechargeLog.count({ where }),
    ]);
    return { customer, recharges, total, page, pageSize };
}
