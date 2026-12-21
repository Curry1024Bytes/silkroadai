import { redirectIfDemo } from '@/lib/partner/demo-page';
import { tenantPageTitle } from '@/lib/tenant/metadata';
import Link from 'next/link';
import { ArrowLeft, ArrowUpRight, ChevronRight, Search } from 'lucide-react';
import { getLocale, getMessages } from '@/lib/i18n/server';
import { partnerMessages } from '@/lib/i18n/messages/partner';
import { reportMessages } from '@/lib/i18n/messages/partner-reports';
import { customerBalances, getPartnerCustomerRecharges, partnerPageNumber } from '@/lib/partner/customers';
import { customerModels, customerReport } from '@/lib/partner/reports';
import { reportRange, reportLink, type ReportQuery } from '@/lib/partner/report-period';
import {
    activityLink,
    Amount,
    InvalidRange,
    margin,
    Metrics,
    PageTitle,
    Pager,
    PeriodPicker,
    reportTenant,
} from '../report-ui';

const size = 20;
const path = '/partner/customers';
export const dynamic = 'force-dynamic';
export async function generateMetadata() {
    return { title: await tenantPageTitle((await getMessages(partnerMessages)).customers.title) };
}

export default async function PartnerCustomersPage({ searchParams }: { searchParams: Promise<ReportQuery> }) {
    await redirectIfDemo('customers');
    const [tenant, locale, query] = await Promise.all([reportTenant(), getLocale(), searchParams]);
    if (!tenant) return null;
    const messages = partnerMessages[locale];
    const m = messages.customers;
    const t = reportMessages[locale];
    const range = reportRange(query, 'all');
    if (!range) return <InvalidRange path={path} locale={locale} />;
    const sort = query.sort === 'recent' || query.sort === 'spend' ? query.sort : 'profit';
    const q = typeof query.q === 'string' ? query.q.trim().slice(0, 255) : '';
    const page = partnerPageNumber(typeof query.page === 'string' ? query.page : null);
    const customer = typeof query.customer === 'string' ? query.customer : '';
    const listParams = { sort, q };
    const keep = customer ? { ...listParams, customer } : listParams;
    const link = (p: number) => reportLink(path, range, { ...keep, page: String(p) });
    const timestamp = new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Asia/Shanghai',
    });
    const unavailable = <span className="text-xs text-portal-muted">{m.unavailable}</span>;
    const payments = customer ? await getPartnerCustomerRecharges(tenant, customer, page, size, range) : null;
    const notFound = (
        <div className="partner-panel p-6">
            <p>{m.notFound}</p>
            <Link className="partner-link mt-3" href={path}>
                {m.title}
            </Link>
        </div>
    );
    if (customer && !payments) return notFound;
    const report = await customerReport(tenant, range, {
        sort,
        search: customer ? '' : q,
        customerId: customer,
        page: customer ? 1 : page,
        size,
    });
    const [balances, models] = await Promise.all([
        customerBalances(
            tenant,
            report.rows.map((row) => row.id),
        ),
        customer ? customerModels(tenant, customer, range) : [],
    ]);
    function balanceFor(id: string) {
        const b = balances.get(id);
        return b?.balanceCny == null ? (
            unavailable
        ) : (
            <>
                <Amount value={b.balanceCny} />
                {b.stale && <small className="ml-1 text-portal-muted">{m.stale}</small>}
            </>
        );
    }
    const picker = <PeriodPicker locale={locale} path={path} range={range} keep={keep} />;
    const headers = [t.spend, t.cost, t.profit, t.margin];
    const metrics = <Metrics summary={report.totals} locale={locale} />;
    if (customer && payments) {
        const person = report.rows[0];
        if (!person) return notFound;
        return (
            <div className="space-y-5">
                <Link href={reportLink(path, range, listParams)} className="partner-link">
                    <ArrowLeft size={15} aria-hidden />
                    {m.title}
                </Link>
                <PageTitle title={person.email}>
                    <Link className="partner-action partner-primary" href={activityLink(range, customer)}>
                        {t.records}
                        <ArrowUpRight size={15} aria-hidden />
                    </Link>
                </PageTitle>
                <p className="partner-note">
                    {person.username ?? '—'} · {m.createdAt} {timestamp.format(person.registered)}
                </p>
                {picker}
                {metrics}
                <div className="partner-panel flex flex-wrap gap-x-8 gap-y-3 px-5 py-4 text-sm">
                    <span>
                        {t.recharge} <Amount value={person.recharge} />
                    </span>
                    <span>
                        {t.balance} {balanceFor(person.id)}
                    </span>
                </div>
                <section className="partner-panel">
                    <h2 className="p-5">{t.models}</h2>
                    <div className="overflow-x-auto">
                        <table className="partner-table partner-customer-table">
                            <thead>
                                <tr>
                                    {[messages.earnings.model, messages.earnings.count, ...headers].map((label) => (
                                        <th key={label}>{label}</th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {models.map((row) => (
                                    <tr key={row.model}>
                                        <td>
                                            <Link
                                                href={activityLink(range, customer, row.model)}
                                                className="partner-link"
                                            >
                                                {row.model}
                                                <ChevronRight size={14} aria-hidden />
                                            </Link>
                                        </td>
                                        <td data-label={messages.earnings.count}>{row.entries}</td>
                                        <td data-label={t.spend}>
                                            <Amount value={row.spend} />
                                        </td>
                                        <td data-label={t.cost}>
                                            <Amount value={row.cost} />
                                        </td>
                                        <td data-label={t.profit}>
                                            <Amount value={row.profit} profit />
                                        </td>
                                        <td data-label={t.margin}>{margin(row)}</td>
                                    </tr>
                                ))}
                                {!models.length && (
                                    <tr>
                                        <td colSpan={6}>{t.noModels}</td>
                                    </tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                </section>
                <section className="partner-panel">
                    <h2 className="p-5">{m.recharges}</h2>
                    <div className="overflow-x-auto">
                        <table className="partner-table partner-customer-table">
                            <thead>
                                <tr>
                                    {[m.order, m.amount, m.balanceAfter, m.paidAt].map((label) => (
                                        <th key={label}>{label}</th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {payments.recharges.map((r) => (
                                    <tr key={r.id}>
                                        <td>
                                            <code>{r.order_id}</code>
                                        </td>
                                        <td data-label={m.amount}>
                                            <Amount value={r.amount} />
                                        </td>
                                        <td data-label={m.balanceAfter}>
                                            <Amount value={r.balance_after} />
                                        </td>
                                        <td data-label={m.paidAt}>
                                            {timestamp.format(r.order?.paidAt ?? r.created_at)}
                                        </td>
                                    </tr>
                                ))}
                                {!payments.recharges.length && (
                                    <tr>
                                        <td colSpan={4}>{m.emptyRecharges}</td>
                                    </tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                    <Pager page={page} size={size} total={payments.total} href={link} locale={locale} />
                </section>
                <p className="partner-note">
                    {t.periodNote} {t.customerNote}
                </p>
            </div>
        );
    }
    return (
        <div className="space-y-5">
            <PageTitle title={m.title}>
                <span className="partner-tag">{m.summary(report.total)}</span>
            </PageTitle>
            {picker}
            {metrics}
            <section className="partner-panel">
                <form action={path} className="partner-tools flex flex-wrap items-center gap-2 p-4">
                    <input type="hidden" name="period" value={range.period} />
                    {range.period === 'custom' && (
                        <>
                            <input type="hidden" name="from" value={range.from} />
                            <input type="hidden" name="to" value={range.to} />
                        </>
                    )}
                    <input
                        className="min-w-0 flex-1 basis-52"
                        type="search"
                        name="q"
                        maxLength={255}
                        placeholder={t.search}
                        aria-label={t.search}
                        defaultValue={q}
                    />
                    <select name="sort" aria-label={t.sort} defaultValue={sort}>
                        <option value="profit">{t.rankProfit}</option>
                        <option value="spend">{t.rankSpend}</option>
                        <option value="recent">{t.byDate}</option>
                    </select>
                    <button type="submit" className="partner-action partner-primary">
                        <Search size={15} aria-hidden />
                        {t.apply}
                    </button>
                    {q && (
                        <Link className="partner-link" href={reportLink(path, range, { sort })}>
                            {t.clear}
                        </Link>
                    )}
                </form>
                <div className="overflow-x-auto">
                    <table className="partner-table partner-customer-table">
                        <thead>
                            <tr>
                                {[t.customer, t.recharge, ...headers, t.balance].map((label) => (
                                    <th key={label} scope="col">
                                        {label}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {report.rows.map((row) => (
                                <tr key={row.id}>
                                    <td>
                                        <Link
                                            className="partner-link"
                                            href={reportLink(path, range, { ...listParams, customer: row.id })}
                                        >
                                            {row.email}
                                            <ChevronRight className="shrink-0" size={14} aria-hidden />
                                        </Link>
                                        <p className="mt-1 text-xs text-portal-muted">
                                            {row.username ?? '—'} · {timestamp.format(row.registered)}
                                        </p>
                                    </td>
                                    <td data-label={t.recharge}>
                                        <Amount value={row.recharge} />
                                    </td>
                                    <td data-label={t.spend}>
                                        <Amount value={row.spend} />
                                    </td>
                                    <td data-label={t.cost}>
                                        <Amount value={row.cost} />
                                    </td>
                                    <td data-label={t.profit}>
                                        <Amount value={row.profit} profit />
                                    </td>
                                    <td data-label={t.margin}>{margin(row)}</td>
                                    <td data-label={t.balance}>{balanceFor(row.id)}</td>
                                </tr>
                            ))}
                        </tbody>
                        {report.total > 0 && (
                            <tfoot>
                                <tr>
                                    <th>{t.totals}</th>
                                    <td data-label={t.recharge}>
                                        <Amount value={report.totals.recharge} />
                                    </td>
                                    <td data-label={t.spend}>
                                        <Amount value={report.totals.spend} />
                                    </td>
                                    <td data-label={t.cost}>
                                        <Amount value={report.totals.cost} />
                                    </td>
                                    <td data-label={t.profit}>
                                        <Amount value={report.totals.profit} profit />
                                    </td>
                                    <td data-label={t.margin}>{margin(report.totals)}</td>
                                    <td>—</td>
                                </tr>
                            </tfoot>
                        )}
                    </table>
                </div>
                {!report.rows.length && <p className="partner-empty">{q ? t.noResults : m.empty}</p>}
                <Pager page={page} size={size} total={report.total} href={link} locale={locale} />
            </section>
            <p className="partner-note">
                {t.periodNote} {t.customerNote}
            </p>
        </div>
    );
}
