import { redirectIfDemo } from '@/lib/partner/demo-page';
import { tenantPageTitle } from '@/lib/tenant/metadata';
import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import Link from 'next/link';
import { Search } from 'lucide-react';
import { getAdminUser } from '@/lib/admin/auth';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { getLocale, getMessages } from '@/lib/i18n/server';
import { intlLocale } from '@/lib/i18n';
import { partnerMessages } from '@/lib/i18n/messages/partner';
import { listPartnerActivity, readPartnerActivityFilters } from '@/lib/partner/operating-activity';
import { BIZ_TZ_NAME } from '@/lib/time/biz-day';
import { Amount } from '../report-ui';
import { reportMessages } from '@/lib/i18n/messages/partner-reports';
import { BillingGroupLabel } from '@/components/admin/BillingGroupLabel';
import { prisma } from '@/lib/db';

export const dynamic = 'force-dynamic';
export async function generateMetadata() {
    const m = await getMessages(partnerMessages);
    return { title: await tenantPageTitle(m.earnings.title) };
}

const inputClass = 'mt-1 h-9 w-full rounded-lg border border-portal-line bg-portal-canvas px-2 text-portal-ink';
const columnClass = 'px-3 py-2 text-left font-medium';
const moneyColumn = 'whitespace-nowrap px-3 py-2 text-right tabular-nums';

export default async function PartnerEarningsPage({
    searchParams,
}: {
    searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
    await redirectIfDemo('earnings');
    const h = await headers();
    const user = await getAdminUser(new NextRequest('http://internal/partner/earnings', { headers: h }));
    if (!user?.tenant_id || user.tenant_id === PLATFORM_TENANT_ID) return null;
    const [m, locale, query] = await Promise.all([getMessages(partnerMessages), getLocale(), searchParams]);
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (typeof value === 'string') params.set(key, value);
    const filters = readPartnerActivityFilters(params);
    const t = reportMessages[locale];
    const selected = filters?.customerId
        ? await prisma.user.findFirst({
              where: { id: filters.customerId, tenant_id: user.tenant_id, role: 'customer' },
              select: { email: true },
          })
        : null;
    const data =
        filters && (!filters.customerId || selected) ? await listPartnerActivity(user.tenant_id, filters) : null;
    const groupKeys = [...new Set(data?.rows.map((row) => row.request.group_key) ?? [])];
    const groups = groupKeys.length
        ? await prisma.channelGroup.findMany({
              where: { tenant_id: PLATFORM_TENANT_ID, key: { in: groupKeys } },
              select: { key: true, newapi_group: true, display_name: true },
          })
        : [];
    const groupsByKey = new Map(groups.map((group) => [group.key, group]));
    const fmt = new Intl.DateTimeFormat(intlLocale(locale), {
        timeZone: BIZ_TZ_NAME,
        dateStyle: 'short',
        timeStyle: 'medium',
    });
    const kind = { consume: m.earnings.consume, adjustment: m.earnings.adjustment, refund: m.earnings.refund };
    const pageHref = (page: number) => {
        const nextParams = new URLSearchParams(params);
        nextParams.set('page', String(page));
        return `/partner/earnings?${nextParams}`;
    };

    return (
        <div className="space-y-5">
            <h1 className="text-2xl font-bold text-portal-ink">{m.earnings.title}</h1>

            <p className="partner-note">{t.personalNote}</p>
            {selected && filters && (
                <Link
                    href={`/partner/customers?customer=${filters.customerId}${filters.from && filters.to ? `&period=custom&from=${filters.from}&to=${filters.to}` : ''}`}
                    className="partner-link"
                >
                    ← {selected.email}
                </Link>
            )}
            <form
                action="/partner/earnings"
                className="partner-panel partner-tools grid grid-cols-2 items-end gap-3 p-4 xl:grid-cols-[1.5fr_1.5fr_1fr_1fr_auto]"
            >
                {selected && filters && <input type="hidden" name="customer_id" value={filters.customerId} />}
                {[
                    { name: 'customer', label: m.earnings.customer, type: 'search', maxLength: 255 },
                    { name: 'model', label: m.earnings.model, type: 'search', maxLength: 180 },
                    { name: 'from', label: m.earnings.from, type: 'date' },
                    { name: 'to', label: m.earnings.to, type: 'date' },
                ].map(({ name, label, type, maxLength }) => (
                    <label key={name} className="min-w-0 text-xs text-portal-muted">
                        {label}
                        <input
                            type={type}
                            name={name}
                            maxLength={maxLength}
                            disabled={name === 'customer' && !!selected}
                            defaultValue={name === 'customer' && selected ? selected.email : (params.get(name) ?? '')}
                            className={inputClass}
                        />
                    </label>
                ))}
                <div className="col-span-2 flex flex-wrap items-center gap-3 xl:col-span-1">
                    <button type="submit" className="partner-action partner-primary">
                        <Search size={15} aria-hidden="true" />
                        {m.earnings.filter}
                    </button>
                    {params.size > 0 && (
                        <Link className="partner-link" href="/partner/earnings">
                            {t.clear}
                        </Link>
                    )}
                </div>
            </form>

            {!data ? (
                <p role="alert" className="text-sm text-status-error-text">
                    {m.earnings.invalidFilters}
                </p>
            ) : (
                <>
                    <dl className="partner-metrics">
                        <div>
                            <dt>{m.earnings.count}</dt>
                            <dd>{data.total}</dd>
                        </div>
                        <div>
                            <dt>{m.earnings.revenue}</dt>
                            <dd>
                                <Amount value={data.totals.retailCny} />
                            </dd>
                        </div>
                        <div>
                            <dt>{m.earnings.cost}</dt>
                            <dd>
                                <Amount value={data.totals.wholesaleCny} />
                            </dd>
                        </div>
                        <div>
                            <dt>{t.profit}</dt>
                            <dd>
                                <Amount value={data.totals.profitCny} profit />
                            </dd>
                        </div>
                    </dl>
                    <div className="partner-panel overflow-x-auto">
                        <table className="partner-events partner-customer-table w-full text-sm">
                            <thead className="border-b border-portal-line bg-portal-soft text-portal-muted">
                                <tr>
                                    <th scope="col" className={columnClass}>
                                        {m.earnings.customer}
                                    </th>
                                    <th scope="col" className={columnClass}>
                                        {m.earnings.model}
                                    </th>
                                    <th scope="col" className={columnClass}>
                                        {m.earnings.reference}
                                    </th>
                                    <th scope="col" className={moneyColumn}>
                                        {m.earnings.revenue}
                                    </th>
                                    <th scope="col" className={moneyColumn}>
                                        {m.earnings.cost}
                                    </th>
                                    <th scope="col" className={moneyColumn}>
                                        {m.earnings.profit}
                                    </th>
                                    <th scope="col" className={columnClass}>
                                        {m.earnings.settledAt}
                                    </th>
                                </tr>
                            </thead>
                            <tbody>
                                {data.rows.map((row) => (
                                    <tr
                                        key={row.newapi_log_id}
                                        className="border-b border-portal-line/50 align-top last:border-0"
                                    >
                                        <td className="min-w-36 max-w-60 break-all px-3 py-2">
                                            {row.request.owner_call ? (
                                                row.request.user_label
                                            ) : (
                                                <Link
                                                    className="partner-link"
                                                    href={`/partner/customers?customer=${row.request.user_id}${filters?.from && filters.to ? `&period=custom&from=${filters.from}&to=${filters.to}` : ''}`}
                                                >
                                                    {row.request.user_label}
                                                </Link>
                                            )}
                                            {row.request.owner_call && (
                                                <p className="text-xs text-portal-muted">{m.earnings.owner}</p>
                                            )}
                                        </td>
                                        <td className="min-w-36 max-w-60 break-all px-3 py-2">
                                            {row.request.model}
                                            <BillingGroupLabel
                                                name={
                                                    groupsByKey.get(row.request.group_key)?.newapi_group ??
                                                    row.request.group_key
                                                }
                                                description={groupsByKey.get(row.request.group_key)?.display_name}
                                                className="mt-1 block text-xs"
                                            />
                                            {row.request.condition && (
                                                <p className="text-xs text-portal-muted">{row.request.condition}</p>
                                            )}
                                        </td>
                                        <td className="min-w-40 max-w-64 break-all px-3 py-2 text-xs">
                                            <p className="mb-1 text-portal-muted">
                                                {kind[row.kind as keyof typeof kind] ?? row.kind}
                                            </p>
                                            <code className="select-all">
                                                {row.request.task_id ?? row.request.newapi_request_id ?? row.request.id}
                                            </code>
                                        </td>
                                        <td className={moneyColumn} data-label={m.earnings.revenue}>
                                            ¥{row.retail_cny.toString()}
                                        </td>
                                        <td className={moneyColumn} data-label={m.earnings.cost}>
                                            ¥{row.wholesale_cny.toString()}
                                        </td>
                                        <td className={moneyColumn} data-label={t.profit}>
                                            <Amount value={row.profit_cny} profit />
                                        </td>
                                        <td
                                            data-label={m.earnings.settledAt}
                                            className="whitespace-nowrap px-3 py-2 text-xs text-portal-muted"
                                        >
                                            <time dateTime={row.occurred_at.toISOString()}>
                                                {fmt.format(row.occurred_at)}
                                            </time>
                                        </td>
                                    </tr>
                                ))}
                                {data.rows.length === 0 && (
                                    <tr>
                                        <td colSpan={7} className="p-6 text-center text-portal-muted">
                                            {m.earnings.empty}
                                        </td>
                                    </tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                    {(data.page > 1 || data.page * data.pageSize < data.total) && (
                        <nav aria-label={m.earnings.title} className="flex items-center justify-end gap-4 text-sm">
                            {data.page > 1 && (
                                <Link href={pageHref(data.page - 1)} className="underline">
                                    {m.customers.previous}
                                </Link>
                            )}
                            <span className="tabular-nums text-portal-muted">
                                {data.page} / {Math.max(1, Math.ceil(data.total / data.pageSize))}
                            </span>
                            {data.page * data.pageSize < data.total && (
                                <Link href={pageHref(data.page + 1)} className="underline">
                                    {m.customers.next}
                                </Link>
                            )}
                        </nav>
                    )}
                </>
            )}
        </div>
    );
}
