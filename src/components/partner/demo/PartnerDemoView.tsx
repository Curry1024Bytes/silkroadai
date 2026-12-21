'use client';

import { useMemo, useState, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, ChartSpline, ChevronRight, ListOrdered, Play, Users, Wallet } from 'lucide-react';
import { PartnerTrend } from '@/app/(authenticated)/partner/dashboard/trend';
import { intlLocale, type Locale } from '@/lib/i18n';
import { partnerMessages } from '@/lib/i18n/messages/partner';
import { reportMessages } from '@/lib/i18n/messages/partner-reports';
import { demoModelNames } from '@/lib/partner/demo-simulation';
import type { DemoConfig, DemoEvent, DemoLedger, DemoModel } from '@/lib/partner/demo-types';
import { getBizDayStartUTC, BIZ_TZ_NAME } from '@/lib/time/biz-day';
import { overview, balanceHistory } from './report';

const tabs = { dashboard: ChartSpline, customers: Users, earnings: ListOrdered, wallet: Wallet };
type Tab = keyof typeof tabs;
const periods = ['today', 'yesterday', 'week', 'month', '30d', 'all'] as const;
const currency = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (value: number) => (value < 0 ? '−¥' : '¥') + currency.format(Math.abs(value) / 100);
const gain = (value: number) => <span className={value < 0 ? 'partner-loss' : 'partner-gain'}>{money(value)}</span>;
const size = 12;

function Table<T extends { id: number }>({
    headings,
    rows,
    cells,
    locale,
    empty,
}: {
    headings: string[];
    rows: T[];
    cells: (row: T) => ReactNode[];
    locale: Locale;
    empty: string;
}) {
    const [requested, go] = useState(1);
    const pages = Math.ceil(rows.length / size);
    const page = Math.min(requested, pages);
    const m = partnerMessages[locale].customers;
    if (!rows.length) return <p className="partner-empty">{empty}</p>;
    return (
        <>
            <div className="overflow-x-auto">
                <table className="partner-table partner-customer-table">
                    <thead>
                        <tr>
                            {headings.map((label) => (
                                <th scope="col" key={label}>
                                    {label}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {rows.slice((page - 1) * size, page * size).map((row) => (
                            <tr key={row.id}>
                                {cells(row).map((cell, i) => (
                                    <td key={headings[i]} data-label={headings[i]}>
                                        {cell}
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {pages > 1 && (
                <nav className="flex items-center justify-end gap-3 border-t border-portal-line p-3 text-sm">
                    <button
                        disabled={page === 1}
                        className="partner-action disabled:opacity-50"
                        onClick={() => go(page - 1)}
                    >
                        {m.previous}
                    </button>
                    {page} / {pages}
                    <button
                        disabled={page === pages}
                        className="partner-action disabled:opacity-50"
                        onClick={() => go(page + 1)}
                    >
                        {m.next}
                    </button>
                </nav>
            )}
        </>
    );
}

type Props = {
    ledger: DemoLedger;
    config: DemoConfig;
    locale: Locale;
    now: number;
    onSimulate: (customerId: number, model: DemoModel) => void;
    busy: boolean;
    initialTab?: Tab;
};

export function PartnerDemoView({ ledger, config, locale, now, onSimulate, busy, initialTab = 'dashboard' }: Props) {
    const m = partnerMessages[locale];
    const t = reportMessages[locale];
    const e = m.earnings;
    const zh = locale === 'zh';
    const [tab, setTab] = useState<Tab>(initialTab);
    const [period, setPeriod] = useState<(typeof periods)[number]>(initialTab === 'dashboard' ? 'week' : 'all');
    const [query, setQuery] = useState('');
    const [sort, setSort] = useState<'spend' | 'profit'>('profit');
    const [filter, setFilter] = useState('');
    const [selected, setSelected] = useState(ledger.customers[0]?.id);
    const [detail, setDetail] = useState(false);
    const [model, setModel] = useState(config.models[0]);
    const today = +getBizDayStartUTC(new Date(now));
    const report = useMemo(() => overview(ledger, period, today), [ledger, period, today]);
    const { total, entries, customers } = report;
    const person = customers.find((c) => c.id === selected);
    const showingPerson = detail && person;
    const byId = new Map(customers.map((c) => [c.id, c]));
    const stamp = new Intl.DateTimeFormat(intlLocale(locale), {
        dateStyle: 'short',
        timeStyle: 'medium',
        timeZone: BIZ_TZ_NAME,
    });
    const kind = { consume: e.consume, refund: e.refund, failed: zh ? '失败' : 'Failed', recharge: t.recharge };
    const needle = query.trim().toLowerCase();
    const matches = (customerId: number) => {
        if (!needle) return true;
        const { name, email } = byId.get(customerId)!;
        return name.toLowerCase().includes(needle) || email.toLowerCase().includes(needle);
    };
    const sorted = customers.filter((c) => matches(c.id)).sort((a, b) => b[sort] - a[sort]);
    const ranking = sorted.filter((c) => c.calls).slice(0, 5);
    const dashboard = tab === 'dashboard';
    const wallet = tab === 'wallet';
    const walletRows = useMemo(() => (wallet ? balanceHistory(ledger) : []), [wallet, ledger]);
    const summary = showingPerson || total;
    const metrics = wallet
        ? [
              [zh ? '初始运营余额' : 'Opening balance', money(config.initialBalance * 100)],
              [zh ? '累计批发成本' : 'Total wholesale cost', money(ledger.cost)],
              [t.available, money(ledger.balance)],
          ]
        : [
              [t.spend, money(summary.spend)],
              [t.cost, money(summary.cost)],
              [t.profit, gain(summary.profit)],
              [t.margin, summary.spend > 0 ? ((100 * summary.profit) / summary.spend).toFixed(2) + '%' : '—'],
          ];

    function open(next: Tab, customerId?: number) {
        setTab(next);
        setQuery('');
        setFilter('');
        setDetail(customerId !== undefined);
        if (customerId !== undefined) {
            if (wallet) setPeriod('all');
            setSelected(customerId);
        }
    }
    function customerLink(id: number) {
        return (
            <button className="partner-link cursor-pointer" onClick={() => open('customers', id)}>
                {byId.get(id)!.name}
                <ChevronRight size={14} aria-hidden />
            </button>
        );
    }
    function activity(event: DemoEvent) {
        return (
            <div>
                {event.model} <span className="partner-tag">{kind[event.kind]}</span>
            </div>
        );
    }
    const search = (
        <input
            type="search"
            value={query}
            placeholder={t.search}
            aria-label={t.search}
            onChange={(ev) => setQuery(ev.target.value)}
        />
    );
    const order = (
        <div className="flex gap-1" role="group" aria-label={t.sort}>
            {(['profit', 'spend'] as const).map((key) => (
                <button key={key} className="partner-period" aria-current={key === sort} onClick={() => setSort(key)}>
                    {key === 'profit' ? t.rankProfit : t.rankSpend}
                </button>
            ))}
        </div>
    );

    return (
        <div className="space-y-5">
            <nav className="flex flex-wrap gap-1" aria-label={m.nav.console}>
                {(Object.keys(tabs) as Tab[]).map((key) => {
                    const Icon = tabs[key];
                    return (
                        <button
                            className="partner-period"
                            key={key}
                            onClick={() => open(key)}
                            aria-current={key === tab}
                        >
                            <Icon size={16} aria-hidden />
                            {m.nav[key]}
                        </button>
                    );
                })}
            </nav>
            <div className="partner-panel partner-tools flex flex-wrap items-center gap-2 p-3">
                <span className="mr-auto px-1 text-sm font-medium text-portal-muted">
                    {zh ? '虚拟客户调用' : 'Simulated customer call'}
                </span>
                {showingPerson ? (
                    <strong className="mr-2 text-sm">
                        {showingPerson.name} · {money(showingPerson.balance)}
                    </strong>
                ) : (
                    <select
                        className="w-full sm:w-auto"
                        aria-label={t.customer}
                        value={selected}
                        onChange={(event) => setSelected(Number(event.target.value))}
                    >
                        {customers.map((c) => (
                            <option key={c.id} value={c.id}>
                                {c.name} · {money(c.balance)}
                            </option>
                        ))}
                    </select>
                )}
                <select
                    className="min-w-0 grow sm:grow-0"
                    aria-label={e.model}
                    value={model}
                    onChange={(event) => setModel(event.target.value as DemoModel)}
                >
                    {config.models.map((key) => (
                        <option key={key} value={key}>
                            {demoModelNames[key]}
                        </option>
                    ))}
                </select>
                <button
                    className="partner-action partner-primary disabled:opacity-50"
                    disabled={busy || !person}
                    onClick={() => {
                        if (period === 'yesterday') setPeriod('today');
                        setFilter('');
                        setQuery('');
                        onSimulate(selected, model);
                    }}
                >
                    <Play size={15} aria-hidden />
                    {zh ? '模拟一笔' : 'Simulate call'}
                </button>
            </div>
            {showingPerson && (
                <header className="space-y-2">
                    <button className="partner-link cursor-pointer" onClick={() => open('customers')}>
                        <ArrowLeft size={15} aria-hidden />
                        {m.customers.title}
                    </button>
                    <h2 className="break-all text-lg">{showingPerson.email}</h2>
                    <p className="partner-note">
                        {m.customers.createdAt} {stamp.format(showingPerson.registeredAt)} · {t.balance}{' '}
                        {money(showingPerson.balance)} · {t.recharge} {money(showingPerson.recharge)}
                    </p>
                </header>
            )}
            {!wallet && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap gap-1" role="group" aria-label={t.range}>
                        {periods.map((key) => (
                            <button
                                key={key}
                                className="partner-period"
                                aria-current={key === period}
                                onClick={() => setPeriod(key)}
                            >
                                {t.periods[key]}
                            </button>
                        ))}
                    </div>
                    <span className="partner-note">{t.beijing}</span>
                </div>
            )}
            {(wallet || dashboard || showingPerson) && (
                <dl className={'partner-metrics' + (wallet ? ' partner-funds' : '')}>
                    {metrics.map(([label, value]) => (
                        <div key={String(label)}>
                            <dt>{label}</dt>
                            <dd>{value}</dd>
                        </div>
                    ))}
                </dl>
            )}
            {dashboard && (
                <div className="partner-columns">
                    <section className="partner-panel min-w-0 space-y-4 p-5">
                        <h2>{t.trend}</h2>
                        {entries.length ? (
                            <PartnerTrend locale={locale} {...report.trend(now)} />
                        ) : (
                            <p className="partner-empty">{t.emptyTrend}</p>
                        )}
                    </section>
                    <section className="partner-panel overflow-hidden">
                        <button
                            className="partner-wallet w-full cursor-pointer text-left"
                            onClick={() => open('wallet')}
                        >
                            <span className="flex items-center justify-between">
                                {t.available}
                                <ArrowRight size={16} aria-hidden />
                            </span>
                            <strong>{money(ledger.balance)}</strong>
                            <span>
                                {m.dashboard.customers} · {customers.length}
                            </span>
                        </button>
                        <div className="px-4 py-3">
                            <div className="partner-heading">
                                <h2>{t.ranking}</h2>
                                {order}
                            </div>
                            {ranking.length ? (
                                <ol className="divide-y divide-portal-line">
                                    {ranking.map((c, index) => (
                                        <li key={c.id} className="partner-row">
                                            <span className="partner-rank">{index + 1}</span>
                                            {customerLink(c.id)}
                                            <span className="ml-auto">{money(c[sort])}</span>
                                        </li>
                                    ))}
                                </ol>
                            ) : (
                                <p className="partner-empty">{t.emptyRanking}</p>
                            )}
                        </div>
                    </section>
                </div>
            )}
            {tab === 'customers' && !showingPerson && (
                <section className="partner-panel overflow-hidden">
                    <header className="partner-heading partner-tools gap-3 p-4">
                        <h2>{m.customers.summary(sorted.length)}</h2>
                        {search}
                        {order}
                    </header>
                    <Table
                        key={JSON.stringify([query, sort, period])}
                        locale={locale}
                        empty={t.noResults}
                        rows={sorted}
                        headings={[t.customer, t.recharge, t.spend, t.cost, t.profit, t.balance]}
                        cells={(c) => [
                            <div key="customer">
                                {customerLink(c.id)}
                                <div className="partner-note">{c.email}</div>
                            </div>,
                            money(c.recharge),
                            money(c.spend),
                            money(c.cost),
                            gain(c.profit),
                            money(c.balance),
                        ]}
                    />
                </section>
            )}
            {wallet ? (
                <section className="partner-panel overflow-hidden">
                    <h2 className="p-4">
                        {zh ? '运营余额变动' : 'Balance history'} · {t.beijing}
                    </h2>
                    <Table
                        locale={locale}
                        rows={walletRows}
                        empty={e.empty}
                        headings={[
                            e.settledAt,
                            t.customer,
                            e.model,
                            zh ? '变动金额' : 'Change',
                            zh ? '变动后余额' : 'Balance after',
                        ]}
                        cells={({ event, after }) => [
                            stamp.format(event.at),
                            customerLink(event.customerId),
                            activity(event),
                            money(-event.cost),
                            money(after),
                        ]}
                    />
                </section>
            ) : (
                (dashboard || showingPerson || tab === 'earnings') && (
                    <section className="partner-panel overflow-hidden">
                        <header className="partner-heading partner-tools gap-2 p-4">
                            <h2>{dashboard ? m.dashboard.recent : e.title}</h2>
                            {dashboard ? (
                                <button className="partner-link cursor-pointer" onClick={() => open('earnings')}>
                                    {m.dashboard.viewAll}
                                </button>
                            ) : (
                                <div className="flex flex-wrap gap-2">
                                    {!showingPerson && search}
                                    <select
                                        aria-label={e.filter}
                                        value={filter}
                                        onChange={(ev) => setFilter(ev.target.value)}
                                    >
                                        <option value="">{zh ? '全部模型' : 'All models'}</option>
                                        {config.models.map((key) => (
                                            <option key={key}>{demoModelNames[key]}</option>
                                        ))}
                                    </select>
                                </div>
                            )}
                        </header>
                        <Table
                            key={JSON.stringify([tab, query, filter, period, detail])}
                            locale={locale}
                            empty={e.empty}
                            rows={
                                dashboard
                                    ? entries.slice(0, 5)
                                    : entries.filter(
                                          (row) =>
                                              (showingPerson ? row.customerId === selected : matches(row.customerId)) &&
                                              (!filter || filter === row.model),
                                      )
                            }
                            headings={[e.settledAt, t.customer, e.model, e.revenue, t.cost, e.profit]}
                            cells={(event) => [
                                stamp.format(event.at),
                                showingPerson ? showingPerson.name : customerLink(event.customerId),
                                activity(event),
                                money(event.retail),
                                money(event.cost),
                                gain(event.retail - event.cost),
                            ]}
                        />
                    </section>
                )
            )}
            {showingPerson && (
                <section className="partner-panel overflow-hidden">
                    <h2 className="p-4">{m.customers.recharges}</h2>
                    <Table
                        key={period}
                        locale={locale}
                        rows={report.recharges.filter((event) => event.customerId === selected)}
                        empty={m.customers.emptyRecharges}
                        headings={[m.customers.paidAt, m.customers.amount]}
                        cells={(event) => [stamp.format(event.at), money(event.recharge)]}
                    />
                </section>
            )}
        </div>
    );
}
