import Link from 'next/link';
import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { CalendarDays, ChevronLeft, ChevronRight, Coins, Percent, TrendingUp, WalletCards } from 'lucide-react';
import type { ReactNode } from 'react';
import { getAdminUser } from '@/lib/admin/auth';
import { isPartnerTenant } from '@/lib/partner/group';
import { partnerMessages } from '@/lib/i18n/messages/partner';
import { reportMessages } from '@/lib/i18n/messages/partner-reports';
import { periods, reportLink, type ReportRange } from '@/lib/partner/report-period';
import type { Amounts } from '@/lib/partner/reports';
import type { Locale } from '@/lib/locale';
import { toBizDateStr } from '@/lib/time/biz-day';

export async function reportTenant() {
    const user = await getAdminUser(new NextRequest('http://internal/partner', { headers: await headers() }));
    return isPartnerTenant(user?.tenant_id) ? user.tenant_id : null;
}

const action = 'partner-action';

export function PageTitle({ title, children }: { title: string; children?: ReactNode }) {
    return (
        <header className="flex flex-wrap items-center justify-between gap-3">
            <h1>{title}</h1>
            {children}
        </header>
    );
}

export function PeriodPicker({
    path,
    range,
    locale,
    keep = {},
}: {
    path: string;
    range: ReportRange;
    locale: Locale;
    keep?: Record<string, string>;
}) {
    const t = reportMessages[locale];
    const dates = partnerMessages[locale].earnings;
    return (
        <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="relative flex flex-wrap items-center gap-1" role="group" aria-label={t.range}>
                {periods
                    .filter((p) => p !== 'custom')
                    .map((p) => (
                        <Link
                            key={p}
                            prefetch={false}
                            className="partner-period"
                            aria-current={p === range.period ? 'true' : undefined}
                            href={reportLink(path, { ...range, period: p }, keep)}
                        >
                            {t.periods[p]}
                        </Link>
                    ))}
                <details key={range.period}>
                    <summary
                        className="partner-period flex list-none items-center gap-1 [&::-webkit-details-marker]:hidden"
                        aria-current={range.period === 'custom' ? 'true' : undefined}
                    >
                        <CalendarDays size={15} aria-hidden />
                        {t.periods.custom}
                    </summary>
                    <form
                        action={path}
                        className="partner-dates absolute right-0 top-full z-20 mt-1 grid gap-3 rounded-xl border bg-white p-4 shadow-lg"
                    >
                        <input type="hidden" name="period" value="custom" />
                        {Object.entries(keep).map(([key, value]) => (
                            <input key={key} type="hidden" name={key} value={value} />
                        ))}
                        <label>
                            {dates.from}
                            <input
                                type="date"
                                name="from"
                                required
                                defaultValue={range.from || toBizDateStr(new Date())}
                            />
                        </label>
                        <label>
                            {dates.to}
                            <input type="date" name="to" required defaultValue={range.to || toBizDateStr(new Date())} />
                        </label>
                        <button type="submit" className={action}>
                            {t.apply}
                        </button>
                    </form>
                </details>
            </div>
            <p className="text-xs text-portal-muted">
                {range.from ? (range.from === range.to ? range.from : `${range.from} – ${range.to}`) : t.allTime} ·{' '}
                {t.beijing}
            </p>
        </div>
    );
}

export function InvalidRange({ path, locale }: { path: string; locale: Locale }) {
    return (
        <div role="alert" className="partner-panel p-5">
            {partnerMessages[locale].earnings.invalidFilters}{' '}
            <Link className={action} href={path}>
                {reportMessages[locale].clear}
            </Link>
        </div>
    );
}

export function Amount({ value, profit = false }: { value: { toString(): string }; profit?: boolean }) {
    const raw = value.toString();
    const numeric = Number(raw);
    const digits = Math.abs(numeric) < 0.01 ? 8 : Math.abs(numeric) < 1 ? 4 : 2;
    return (
        <span
            className={`partner-number ${profit ? (numeric > 0 ? 'partner-gain' : numeric < 0 ? 'partner-loss' : '') : ''}`}
            title={`¥${raw}`}
        >
            {numeric < 0 ? '−' : ''}¥
            {Math.abs(numeric).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: digits })}
        </span>
    );
}

export function margin(row: Amounts) {
    return row.spend.gt(0) ? `${row.profit.div(row.spend).times(100).toFixed(2)}%` : '—';
}

export function Metrics({ summary, locale }: { summary: Amounts; locale: Locale }) {
    const t = reportMessages[locale];
    const metrics = [
        { label: t.spend, icon: WalletCards, value: <Amount value={summary.spend} /> },
        { label: t.cost, icon: Coins, value: <Amount value={summary.cost} /> },
        { label: t.profit, icon: TrendingUp, value: <Amount value={summary.profit} profit /> },
        { label: t.margin, icon: Percent, value: margin(summary) },
    ];
    return (
        <dl className="partner-metrics">
            {metrics.map(({ label, icon: Icon, value }) => (
                <div key={label}>
                    <dt>
                        <Icon size={16} aria-hidden />
                        {label}
                    </dt>
                    <dd>{value}</dd>
                </div>
            ))}
        </dl>
    );
}

export function Pager({
    page,
    total,
    size,
    href,
    locale,
}: {
    page: number;
    total: number;
    size: number;
    href: (p: number) => string;
    locale: Locale;
}) {
    if (total <= size && page === 1) return null;
    const m = partnerMessages[locale].customers;
    return (
        <nav
            className="flex items-center justify-end gap-3 border-t border-portal-line px-4 py-2 text-sm tabular-nums"
            aria-label={m.pagination}
        >
            {page > 1 && (
                <Link className={action} href={href(page - 1)} aria-label={m.previous}>
                    <ChevronLeft size={16} />
                </Link>
            )}
            {page} / {Math.max(1, Math.ceil(total / size))}
            {page * size < total && (
                <Link className={action} href={href(page + 1)} aria-label={m.next}>
                    <ChevronRight size={16} />
                </Link>
            )}
        </nav>
    );
}

export function activityLink(range: ReportRange, id?: string, model?: string) {
    const params = new URLSearchParams();
    if (range.from) {
        params.set('from', range.from);
        params.set('to', range.to);
    }
    if (id) params.set('customer_id', id);
    if (model) params.set('model', model);
    return `/partner/earnings?${params}`;
}
