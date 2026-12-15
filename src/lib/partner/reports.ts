import 'server-only';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getBizDayStartUTC, getNextBizDayStartUTC, toBizDateStr } from '@/lib/time/biz-day';
import { trendInterval, type ReportRange } from './report-period';

export type CustomerSort = 'profit' | 'spend' | 'recent';
export interface Amounts {
    spend: Prisma.Decimal;
    cost: Prisma.Decimal;
    profit: Prisma.Decimal;
}
export interface CustomerRow extends Amounts {
    id: string;
    email: string;
    username: string | null;
    registered: Date;
    recharge: Prisma.Decimal;
    entries: number;
}
interface CustomerResult extends CustomerRow {
    total: number;
    sum_spend: Prisma.Decimal;
    sum_cost: Prisma.Decimal;
    sum_profit: Prisma.Decimal;
    sum_recharge: Prisma.Decimal;
}

// Prisma DateTime columns are UTC timestamps without time zone. Pass both boundaries explicitly.
function during(range: ReportRange, column = Prisma.sql`e.occurred_at`) {
    return range.start && range.end
        ? Prisma.sql`AND ${column} >= ${range.start} AND ${column} < ${range.end}`
        : Prisma.empty;
}

/** Aggregate each ledger before joining: multiple recharges must never multiply usage or profit. */
export async function customerReport(
    tenant: string,
    range: ReportRange,
    options: {
        sort: CustomerSort;
        page: number;
        size: number;
        search?: string;
        customerId?: string;
        activeOnly?: boolean;
    },
) {
    const { sort, page, size, search, customerId, activeOnly } = options;
    const order =
        sort === 'recent'
            ? Prisma.sql`registered DESC`
            : sort === 'spend'
              ? Prisma.sql`spend DESC`
              : Prisma.sql`profit DESC`;
    // The dashboard ranking only needs customers with activity and skips the top-up scan.
    const rows = await prisma.$queryRaw<CustomerResult[]>`
        WITH customers AS (
            SELECT u.id, u.email, u.newapi_username AS username, u.created_at AS registered
            FROM users u WHERE u.tenant_id = ${tenant}::uuid AND u.role = 'customer'
            ${customerId ? Prisma.sql`AND u.id = ${customerId}::uuid` : Prisma.empty}
            ${search ? Prisma.sql`AND (strpos(lower(u.email), lower(${search})) > 0 OR strpos(lower(u.newapi_username), lower(${search})) > 0)` : Prisma.empty}
        ), usage_by_customer AS (
            SELECT r.user_id, sum(e.retail_cny) AS spend, sum(e.wholesale_cny) AS cost, count(*)::int AS entries
            FROM partner_requests r JOIN customers c ON c.id = r.user_id
            JOIN partner_request_events e ON e.request_id = r.id
            WHERE r.tenant_id = ${tenant}::uuid AND NOT r.owner_call ${during(range)}
            GROUP BY r.user_id
        ), payments AS (
            SELECT l.user_id, sum(l.amount) AS recharge
            FROM recharge_logs l JOIN customers c ON c.id = l.user_id JOIN orders o ON o.id = l.order_id
            WHERE ${activeOnly ? Prisma.sql`false AND` : Prisma.empty} l.source = 'payment' AND l.newapi_quota_added IS NOT NULL AND o.order_type = 'balance'
              AND (o.tenant_id = ${tenant}::uuid OR o.tenant_id IS NULL)
              ${during(range, Prisma.sql`coalesce(o.paid_at, l.created_at)`)}
            GROUP BY l.user_id
        ), report AS (
            SELECT c.*, coalesce(a.entries,0) AS entries, coalesce(a.spend,0) AS spend, coalesce(a.cost,0) AS cost,
                coalesce(a.spend - a.cost,0) AS profit, coalesce(p.recharge,0) AS recharge
            FROM customers c LEFT JOIN usage_by_customer a ON a.user_id = c.id LEFT JOIN payments p ON p.user_id = c.id
            ${activeOnly ? Prisma.sql`WHERE a.entries > 0` : Prisma.empty}
        ), totals AS (
            SELECT count(*)::int AS total, coalesce(sum(spend),0) AS sum_spend, coalesce(sum(cost),0) AS sum_cost,
                   coalesce(sum(profit),0) AS sum_profit, coalesce(sum(recharge),0) AS sum_recharge FROM report
        )
        SELECT p.*, t.* FROM totals t LEFT JOIN (
            SELECT * FROM report ORDER BY ${order}, id LIMIT ${size} OFFSET ${(page - 1) * size}
        ) p ON true ORDER BY ${order}, id`;
    // The totals side always returns one row, even for empty or out-of-range pages.
    const summary = rows[0];
    return {
        rows: rows.filter((row) => row.id !== null),
        total: summary.total,
        totals: {
            spend: summary.sum_spend,
            cost: summary.sum_cost,
            profit: summary.sum_profit,
            recharge: summary.sum_recharge,
        },
    };
}

export async function customerModels(tenant: string, customerId: string, range: ReportRange) {
    return prisma.$queryRaw<(Amounts & { model: string; entries: number })[]>`
        SELECT r.model, count(*)::int AS entries, sum(e.retail_cny) AS spend, sum(e.wholesale_cny) AS cost,
               sum(e.retail_cny - e.wholesale_cny) AS profit
        FROM partner_requests r JOIN partner_request_events e ON e.request_id = r.id
        JOIN users u ON u.id = r.user_id AND u.tenant_id = r.tenant_id AND u.role = 'customer'
        WHERE r.tenant_id = ${tenant}::uuid AND NOT r.owner_call AND r.user_id = ${customerId}::uuid ${during(range)}
        GROUP BY r.model ORDER BY spend DESC, r.model`;
}

export async function partnerOverview(tenant: string, range: ReportRange, now: Date) {
    const today = getBizDayStartUTC(now);
    const tomorrow = getNextBizDayStartUTC(now);
    const month = new Date(`${toBizDateStr(now).slice(0, 7)}-01T00:00:00+08:00`);
    const unit = trendInterval(range);
    // Avoid plotting future hours as zero revenue.
    const lastTick = range.end && range.end < now ? new Date(+range.end - 1) : now;
    const [summary, series] = await prisma.$transaction(
        [
            prisma.$queryRaw<
                (Amounts & {
                    today: Prisma.Decimal;
                    month: Prisma.Decimal;
                    lifetime: Prisma.Decimal;
                    self: Prisma.Decimal;
                    entries: number;
                })[]
            >`
            WITH ledger AS (
                SELECT e.occurred_at, e.retail_cny AS spend, e.wholesale_cny AS cost,
                    e.retail_cny - e.wholesale_cny AS profit, r.owner_call, (true ${during(range)}) AS selected
                FROM partner_requests r JOIN partner_request_events e ON e.request_id = r.id
                WHERE r.tenant_id = ${tenant}::uuid
            )
            SELECT coalesce(sum(spend) FILTER (WHERE selected AND NOT owner_call),0) AS spend,
                coalesce(sum(cost) FILTER (WHERE selected AND NOT owner_call),0) AS cost,
                coalesce(sum(profit) FILTER (WHERE selected AND NOT owner_call),0) AS profit,
                coalesce(sum(cost) FILTER (WHERE selected AND owner_call),0) AS self,
                count(*) FILTER (WHERE selected AND NOT owner_call)::int AS entries,
                coalesce(sum(profit) FILTER (WHERE NOT owner_call AND occurred_at >= ${today} AND occurred_at < ${tomorrow}),0) AS today,
                coalesce(sum(profit) FILTER (WHERE NOT owner_call AND occurred_at >= ${month} AND occurred_at < ${tomorrow}),0) AS month,
                coalesce(sum(profit) FILTER (WHERE NOT owner_call),0) AS lifetime FROM ledger`,
            prisma.$queryRaw<(Amounts & { stamp: Date })[]>`
            WITH series AS (
                SELECT date_trunc(${unit}, e.occurred_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Shanghai') AS stamp,
                       sum(e.retail_cny) AS spend, sum(e.wholesale_cny) AS cost, sum(e.retail_cny-e.wholesale_cny) AS profit
                FROM partner_requests r JOIN partner_request_events e ON e.request_id=r.id
                WHERE r.tenant_id=${tenant}::uuid AND NOT r.owner_call ${during(range)} GROUP BY 1
            ), ticks AS (
                SELECT generate_series(
                    coalesce(date_trunc(${unit}, ${range.start}::timestamp + interval '8 hours'), min(stamp)),
                    date_trunc(${unit}, ${lastTick}::timestamp + interval '8 hours'),
                    ${'1 ' + unit}::interval) AS stamp FROM series
            ) SELECT ticks.stamp, coalesce(spend,0) AS spend, coalesce(cost,0) AS cost, coalesce(profit,0) AS profit
              FROM ticks LEFT JOIN series USING(stamp) ORDER BY ticks.stamp`,
        ],
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    return {
        summary: summary[0],
        unit,
        points: series.map((r) => ({
            label:
                r.stamp
                    .toISOString()
                    .slice(0, unit === 'hour' ? 13 : unit === 'month' ? 7 : 10)
                    .replace('T', ' ') + (unit === 'hour' ? ':00' : ''),
            spend: r.spend.toNumber(),
            cost: r.cost.toNumber(),
            profit: r.profit.toNumber(),
        })),
    };
}
