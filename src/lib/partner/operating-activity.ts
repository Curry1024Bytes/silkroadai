import 'server-only';
import { Prisma } from '@prisma/client';
import { ORDER_STATUS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { getNextBizDayStartUTC, toBizDateStr } from '@/lib/time/biz-day';
import { partnerPageNumber } from './customers';
import { isPartnerTenant } from './group';

type FilterParams = Pick<URLSearchParams, 'get'>;

function parseLedgerDate(date: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const value = new Date(`${date}T00:00:00+08:00`);
    return Number.isFinite(value.getTime()) && toBizDateStr(value) === date ? value : null;
}

export function readPartnerActivityFilters(params: FilterParams) {
    const from = params.get('from') ?? '';
    const to = params.get('to') ?? '';
    const customer = (params.get('customer') ?? '').trim();
    const customerId = params.get('customer_id') || '';
    if (customerId && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(customerId)) return null;
    const model = (params.get('model') ?? '').trim();
    const start = parseLedgerDate(from);
    const end = parseLedgerDate(to);
    if ((from && !start) || (to && !end) || (from && to && from > to) || customer.length > 255 || model.length > 180) {
        return null;
    }
    return {
        from,
        to,
        customer,
        customerId,
        model,
        page: partnerPageNumber(params.get('page')),
        pageSize: Math.min(100, partnerPageNumber(params.get('page_size') ?? '25')),
        occurredAt: {
            ...(start ? { gte: start } : {}),
            ...(end ? { lt: getNextBizDayStartUTC(end) } : {}),
        },
    };
}

const ZERO = new Prisma.Decimal(0);
const UNCONFIRMED_WAIT_MS = 120_000;

const balanceSelect = {
    prepaid_balance_cny: true,
    partner_reserved_cny: true,
    partner_owner_id: true,
    status: true,
} as const;

function operatingBalance(tenant: Prisma.TenantGetPayload<{ select: typeof balanceSelect }>) {
    return {
        balanceCny: tenant.prepaid_balance_cny.toString(),
        reservedCny: tenant.partner_reserved_cny.toString(),
        availableCny: Prisma.Decimal.max(
            ZERO,
            tenant.prepaid_balance_cny.minus(tenant.partner_reserved_cny),
        ).toString(),
        ownerId: tenant.partner_owner_id,
        active: tenant.status === 'active',
    };
}

export async function getPartnerOperatingBalance(tenantId: string) {
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: balanceSelect });
    return operatingBalance(tenant);
}

export async function getOwnedPartnerOperatingBalance(user: { id: string; tenant_id: string | null; role: string }) {
    if (user.role !== 'staff' || !isPartnerTenant(user.tenant_id)) return null;
    const tenant = await prisma.tenant.findUnique({
        where: { id: user.tenant_id, partner_owner_id: user.id },
        select: balanceSelect,
    });
    return tenant && operatingBalance(tenant);
}

/** Net spending funded by this operating balance, including self and customer calls. */
export async function getPartnerOperatingSpend(tenantId: string): Promise<number> {
    const { _sum } = await prisma.partnerRequestEvent.aggregate({
        where: { request: { tenant_id: tenantId } },
        _sum: { wholesale_cny: true },
    });
    return Number(_sum.wholesale_cny ?? 0);
}

export async function listPartnerFunding(tenantId: string, page: number, pageSize: number) {
    const where: Prisma.OrderWhereInput = {
        tenant_id: tenantId,
        status: ORDER_STATUS.COMPLETED,
        OR: [
            { orderType: { in: ['partner_activation', 'partner_balance'] } },
            { orderType: 'balance', auditLogs: { some: { action: 'PARTNER_BALANCE_FUNDED' } } },
        ],
    };
    const [rows, total] = await Promise.all([
        prisma.order.findMany({
            where,
            orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
            skip: (page - 1) * pageSize,
            take: pageSize,
            select: { id: true, orderType: true, amount: true, paidAt: true, completedAt: true },
        }),
        prisma.order.count({ where }),
    ]);
    return { rows, total, page, pageSize };
}

export async function listUnconfirmedPartnerRequests(tenantId: string, page: number, pageSize: number) {
    const where: Prisma.PartnerRequestWhereInput = {
        tenant_id: tenantId,
        created_at: { lt: new Date(Date.now() - UNCONFIRMED_WAIT_MS) },
        OR: [
            { status: 'pending', newapi_request_id: null },
            {
                status: { in: ['accepted', 'rejected', 'task'] },
                newapi_request_id: { not: null },
                events: { none: { kind: 'consume' } },
            },
        ],
    };
    const [rows, total] = await prisma.$transaction(
        [
            prisma.partnerRequest.findMany({
                where,
                orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
                skip: (page - 1) * pageSize,
                take: pageSize,
                select: {
                    id: true,
                    newapi_request_id: true,
                    created_at: true,
                    user_label: true,
                    model: true,
                    reserved_cny: true,
                },
            }),
            prisma.partnerRequest.count({ where }),
        ],
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    return { rows, total, page, pageSize };
}

export async function listPartnerActivity(
    tenantId: string,
    filters: NonNullable<ReturnType<typeof readPartnerActivityFilters>>,
) {
    const { page, pageSize, customer, customerId, model, occurredAt } = filters;
    const where: Prisma.PartnerRequestEventWhereInput = {
        occurred_at: occurredAt,
        request: {
            tenant_id: tenantId,
            ...(customerId ? { user_id: customerId, owner_call: false } : {}),
            ...(customer ? { user_label: { contains: customer, mode: 'insensitive' } } : {}),
            ...(model ? { model } : {}),
        },
    };
    const [rows, customerCharges, ownerCharges] = await prisma.$transaction(
        [
            prisma.partnerRequestEvent.findMany({
                where,
                orderBy: [{ occurred_at: 'desc' }, { newapi_log_id: 'desc' }],
                skip: (page - 1) * pageSize,
                take: pageSize,
                select: {
                    newapi_log_id: true,
                    kind: true,
                    occurred_at: true,
                    retail_cny: true,
                    wholesale_cny: true,
                    request: {
                        select: {
                            id: true,
                            user_id: true,
                            user_label: true,
                            owner_call: true,
                            model: true,
                            group_key: true,
                            condition: true,
                            task_id: true,
                            newapi_request_id: true,
                        },
                    },
                },
            }),
            prisma.partnerRequestEvent.aggregate({
                where: { AND: [where, { request: { owner_call: false } }] },
                _sum: { retail_cny: true, wholesale_cny: true },
                _count: { _all: true },
            }),
            prisma.partnerRequestEvent.aggregate({
                where: { AND: [where, { request: { owner_call: true } }] },
                _sum: { wholesale_cny: true },
                _count: { _all: true },
            }),
        ],
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    const retail = customerCharges._sum.retail_cny ?? ZERO;
    const customerWholesale = customerCharges._sum.wholesale_cny ?? ZERO;
    const ownerWholesale = ownerCharges._sum.wholesale_cny ?? ZERO;
    return {
        rows: rows.map((row) => ({
            ...row,
            profit_cny: row.request.owner_call ? ZERO : row.retail_cny.minus(row.wholesale_cny),
        })),
        total: customerCharges._count._all + ownerCharges._count._all,
        page,
        pageSize,
        totals: {
            retailCny: retail.toString(),
            wholesaleCny: customerWholesale.plus(ownerWholesale).toString(),
            profitCny: retail.minus(customerWholesale).toString(),
        },
    };
}
