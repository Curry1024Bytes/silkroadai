import { redirectIfDemo } from '@/lib/partner/demo-page';
import { tenantPageTitle } from '@/lib/tenant/metadata';
import Link from 'next/link';
import { ArrowRight, ChartSpline, ChevronRight, Settings2, Wallet } from 'lucide-react';
import { getLocale, getMessages } from '@/lib/i18n/server';
import { partnerMessages } from '@/lib/i18n/messages/partner';
import { reportMessages } from '@/lib/i18n/messages/partner-reports';
import { prisma } from '@/lib/db';
import { getPartnerOperatingBalance } from '@/lib/partner/operating-activity';
import { customerReport, partnerOverview } from '@/lib/partner/reports';
import { reportLink, reportRange, type ReportQuery } from '@/lib/partner/report-period';
import { activityLink, Amount, InvalidRange, Metrics, PageTitle, PeriodPicker, reportTenant } from '../report-ui';
import { PartnerTrend } from './trend';

export const dynamic = 'force-dynamic';
const path = '/partner/dashboard';
export async function generateMetadata() {
    return { title: await tenantPageTitle((await getMessages(partnerMessages)).dashboard.title) };
}

export default async function PartnerDashboardPage({ searchParams }: { searchParams: Promise<ReportQuery> }) {
    await redirectIfDemo('dashboard');
    const [tenant, locale, query] = await Promise.all([reportTenant(), getLocale(), searchParams]);
    if (!tenant) return null;
    const m = partnerMessages[locale];
    const t = reportMessages[locale];
    const now = new Date();
    const range = reportRange(query, 'week', now);
    if (!range) return <InvalidRange path={path} locale={locale} />;
    const sort = query.sort === 'spend' ? 'spend' : 'profit';
    const [balance, { summary, points, unit }, ranking, customerCount, activity] = await Promise.all([
        getPartnerOperatingBalance(tenant),
        partnerOverview(tenant, range, now),
        customerReport(tenant, range, { sort, page: 1, size: 5, activeOnly: true }),
        prisma.user.count({ where: { tenant_id: tenant, role: 'customer' } }),
        prisma.partnerRequestEvent.findMany({
            where: {
                request: { tenant_id: tenant },
                ...(range.start && range.end && { occurred_at: { gte: range.start, lt: range.end } }),
            },
            orderBy: [{ occurred_at: 'desc' }, { newapi_log_id: 'desc' }],
            take: 5,
            select: {
                newapi_log_id: true,
                wholesale_cny: true,
                occurred_at: true,
                request: { select: { user_id: true, user_label: true, model: true, owner_call: true } },
            },
        }),
    ]);
    return (
        <div className="space-y-5">
            <PageTitle title={m.dashboard.title}>
                <div className="flex items-center gap-2">
                    <Link className="partner-action" href="/partner/pricing">
                        <Settings2 size={16} aria-hidden />
                        {m.nav.pricing}
                    </Link>
                    <Link className="partner-action partner-primary" href="/partner/wallet">
                        <Wallet size={16} aria-hidden />
                        {t.wallet}
                    </Link>
                </div>
            </PageTitle>
            <PeriodPicker path={path} range={range} locale={locale} keep={{ sort }} />
            <Metrics summary={summary} locale={locale} />
            <div className="partner-columns">
                <section className="partner-panel min-w-0 space-y-4 p-5">
                    <header className="partner-heading">
                        <h2>{t.trend}</h2>
                        <span className="partner-tag">{t[unit]}</span>
                    </header>
                    {summary.entries ? (
                        <PartnerTrend points={points} locale={locale} unit={unit} />
                    ) : (
                        <div className="partner-empty min-h-64">
                            <ChartSpline size={38} strokeWidth={1.4} aria-hidden />
                            {t.emptyTrend}
                        </div>
                    )}
                </section>
                <section className="partner-panel overflow-hidden">
                    <Link href="/partner/wallet" className="partner-wallet">
                        <span className="flex items-center justify-between gap-2">
                            {t.available}
                            <ArrowRight size={18} aria-hidden />
                        </span>
                        <strong>
                            <Amount value={balance.availableCny} />
                        </strong>
                        <span>
                            {m.dashboard.reserved} <Amount value={balance.reservedCny} />
                        </span>
                    </Link>
                    <dl className="partner-key-values">
                        {[
                            [t.dayProfit, summary.today],
                            [t.monthProfit, summary.month],
                            [t.allProfit, summary.lifetime],
                        ].map(([label, v]) => (
                            <div key={String(label)}>
                                <dt>{String(label)}</dt>
                                <dd>
                                    <Amount value={v} profit />
                                </dd>
                            </div>
                        ))}
                        <div>
                            <dt>
                                {t.self} · {t.periods[range.period]}
                            </dt>
                            <dd>
                                <Amount value={summary.self} />
                            </dd>
                        </div>
                        <div>
                            <dt>{m.dashboard.customers}</dt>
                            <dd>
                                <Link href="/partner/customers" className="partner-link">
                                    {customerCount}
                                    <ChevronRight size={14} aria-hidden />
                                </Link>
                            </dd>
                        </div>
                    </dl>
                </section>
            </div>
            <div className="grid gap-5 xl:grid-cols-2">
                <section className="partner-panel min-w-0 p-5">
                    <header className="partner-heading">
                        <h2>{t.ranking}</h2>
                        <div className="flex gap-1">
                            {(['profit', 'spend'] as const).map((key) => (
                                <Link
                                    key={key}
                                    prefetch={false}
                                    href={reportLink(path, range, { sort: key })}
                                    className="partner-period"
                                    aria-current={sort === key ? 'true' : undefined}
                                >
                                    {key === 'profit' ? t.rankProfit : t.rankSpend}
                                </Link>
                            ))}
                        </div>
                    </header>
                    {!ranking.rows.length ? (
                        <p className="partner-empty">{t.emptyRanking}</p>
                    ) : (
                        <ol className="mt-3 divide-y divide-portal-line">
                            {ranking.rows.map((r, i) => (
                                <li key={r.id}>
                                    <Link
                                        className="partner-row"
                                        href={reportLink('/partner/customers', range, { customer: r.id, sort })}
                                    >
                                        <span className="partner-rank">{i + 1}</span>
                                        <span className="min-w-0 flex-1 truncate" title={r.email}>
                                            {r.email}
                                        </span>
                                        <Amount value={r[sort]} profit={sort === 'profit'} />
                                        <ChevronRight size={14} aria-hidden className="text-portal-muted" />
                                    </Link>
                                </li>
                            ))}
                        </ol>
                    )}
                    <Link className="partner-link mt-4" href={reportLink('/partner/customers', range, { sort })}>
                        {t.viewCustomers}
                        <ArrowRight size={15} aria-hidden />
                    </Link>
                </section>
                <section className="partner-panel min-w-0 p-5">
                    <header className="partner-heading">
                        <h2>{m.dashboard.recent}</h2>
                        <span className="text-xs text-portal-muted">{m.earnings.cost}</span>
                    </header>
                    {!activity.length ? (
                        <p className="partner-empty">{m.earnings.empty}</p>
                    ) : (
                        <ul className="mt-3 divide-y divide-portal-line">
                            {activity.map((row) => (
                                <li key={row.newapi_log_id}>
                                    <Link
                                        href={activityLink(
                                            range,
                                            row.request.owner_call ? undefined : row.request.user_id,
                                            row.request.model,
                                        )}
                                        className="partner-row"
                                    >
                                        <div className="min-w-0 flex-1">
                                            <div className="truncate">
                                                {row.request.owner_call ? m.earnings.owner : row.request.user_label}
                                            </div>
                                            <p className="truncate text-xs text-portal-muted">
                                                {row.request.model} ·{' '}
                                                {row.occurred_at.toLocaleString(locale, {
                                                    timeZone: 'Asia/Shanghai',
                                                    month: 'numeric',
                                                    day: 'numeric',
                                                    hour: '2-digit',
                                                    minute: '2-digit',
                                                })}
                                            </p>
                                        </div>
                                        <Amount value={row.wholesale_cny} />
                                    </Link>
                                </li>
                            ))}
                        </ul>
                    )}
                    <Link className="partner-link mt-4" href={activityLink(range)}>
                        {m.dashboard.viewAll}
                    </Link>
                </section>
            </div>
            <p className="partner-note">{t.periodNote}</p>
        </div>
    );
}
