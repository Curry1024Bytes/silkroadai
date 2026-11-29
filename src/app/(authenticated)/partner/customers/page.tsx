import Link from 'next/link';
import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { ArrowLeft, ChevronLeft, ChevronRight } from 'lucide-react';
import { getCurrentUser } from '@/lib/auth/session';
import { getLocale, getMessages } from '@/lib/i18n/server';
import { partnerMessages } from '@/lib/i18n/messages/partner';
import { getPartnerCustomerRecharges, listPartnerCustomers, partnerPageNumber } from '@/lib/partner/customers';

const pageSize = 20;
const path = '/partner/customers';

export const dynamic = 'force-dynamic';

export async function generateMetadata() {
    const m = await getMessages(partnerMessages);
    return { title: m.customers.title };
}

function pageHref(page: number, customer?: string) {
    const query = new URLSearchParams({ page: String(page) });
    if (customer) query.set('customer', customer);
    return `${path}?${query}`;
}

export default async function PartnerCustomersPage({
    searchParams,
}: {
    searchParams: Promise<{ customer?: string; page?: string }>;
}) {
    const [h, locale, messages, params] = await Promise.all([
        headers(),
        getLocale(),
        getMessages(partnerMessages),
        searchParams,
    ]);
    const user = await getCurrentUser(
        new NextRequest('http://internal/partner/customers', {
            headers: { cookie: h.get('cookie') ?? '' },
        }),
    );
    if (!user?.tenant_id) return null;
    const m = messages.customers;
    const page = partnerPageNumber(params.page);
    const customer = typeof params.customer === 'string' ? params.customer : undefined;
    const timestamp = new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Asia/Shanghai',
    });
    const money = new Intl.NumberFormat(locale, {
        style: 'currency',
        currency: 'CNY',
        currencyDisplay: 'narrowSymbol',
        maximumFractionDigits: 4,
    });
    const data = customer
        ? await getPartnerCustomerRecharges(user.tenant_id, customer, page, pageSize)
        : await listPartnerCustomers(user.tenant_id, page, pageSize);
    const title = customer ? m.recharges : m.title;

    return (
        <div className="mx-auto max-w-5xl space-y-5">
            {customer && (
                <Link
                    href={path}
                    className="inline-flex items-center gap-2 text-sm text-portal-muted hover:text-portal-ink"
                >
                    <ArrowLeft size={16} aria-hidden="true" /> {m.title}
                </Link>
            )}
            <div>
                <h1 className="text-2xl font-semibold text-portal-ink">{title}</h1>
                {data && 'customer' in data ? (
                    <p className="mt-1 break-all text-sm text-portal-muted">{data.customer.email}</p>
                ) : data ? (
                    <p className="mt-1 text-sm text-portal-muted">{m.summary(data.total)}</p>
                ) : null}
            </div>

            {!data ? (
                <p className="text-sm text-portal-muted">{m.notFound}</p>
            ) : (
                <>
                    <div className="overflow-x-auto rounded-lg border border-portal-line">
                        {'users' in data ? (
                            <table className="w-full text-sm">
                                <thead>
                                    <tr className="border-b border-portal-line text-portal-muted">
                                        <th scope="col" className="px-4 py-3 text-left font-medium">
                                            {m.email}
                                        </th>
                                        <th scope="col" className="px-4 py-3 text-left font-medium">
                                            {m.username}
                                        </th>
                                        <th scope="col" className="px-4 py-3 text-right font-medium">
                                            {m.balance}
                                        </th>
                                        <th scope="col" className="px-4 py-3 text-right font-medium">
                                            {m.createdAt}
                                        </th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {data.users.length === 0 && (
                                        <tr>
                                            <td colSpan={4} className="px-4 py-8 text-center text-portal-muted">
                                                {m.empty}
                                            </td>
                                        </tr>
                                    )}
                                    {data.users.map((u) => (
                                        <tr key={u.id} className="border-b border-portal-line/50 last:border-0">
                                            <td className="px-4 py-3">
                                                <Link
                                                    href={pageHref(1, u.id)}
                                                    className="break-all font-medium text-portal-ink underline decoration-portal-line underline-offset-2 hover:text-brand-accent"
                                                >
                                                    {u.email}
                                                </Link>
                                            </td>
                                            <td className="px-4 py-3 font-mono text-xs text-portal-muted">
                                                {u.newapi_username ?? '—'}
                                            </td>
                                            <td className="whitespace-nowrap px-4 py-3 text-right tabular-nums text-portal-ink">
                                                {u.balanceCny === null ? m.unavailable : money.format(u.balanceCny)}
                                                {u.stale && (
                                                    <span className="ml-2 text-xs text-portal-muted">{m.stale}</span>
                                                )}
                                            </td>
                                            <td className="whitespace-nowrap px-4 py-3 text-right text-xs text-portal-muted">
                                                {timestamp.format(u.created_at)}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        ) : (
                            <table className="w-full text-sm">
                                <thead>
                                    <tr className="border-b border-portal-line text-portal-muted">
                                        <th scope="col" className="px-4 py-3 text-left font-medium">
                                            {m.order}
                                        </th>
                                        <th scope="col" className="px-4 py-3 text-right font-medium">
                                            {m.amount}
                                        </th>
                                        <th scope="col" className="px-4 py-3 text-right font-medium">
                                            {m.balanceAfter}
                                        </th>
                                        <th scope="col" className="px-4 py-3 text-right font-medium">
                                            {m.paidAt}
                                        </th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {data.recharges.length === 0 && (
                                        <tr>
                                            <td colSpan={4} className="px-4 py-8 text-center text-portal-muted">
                                                {m.emptyRecharges}
                                            </td>
                                        </tr>
                                    )}
                                    {data.recharges.map((r) => (
                                        <tr key={r.id} className="border-b border-portal-line/50 last:border-0">
                                            <td className="break-all px-4 py-3 font-mono text-xs text-portal-muted">
                                                {r.order_id}
                                            </td>
                                            <td className="whitespace-nowrap px-4 py-3 text-right tabular-nums text-portal-ink">
                                                {money.format(Number(r.amount))}
                                            </td>
                                            <td className="whitespace-nowrap px-4 py-3 text-right tabular-nums text-portal-ink">
                                                {money.format(Number(r.balance_after))}
                                            </td>
                                            <td className="whitespace-nowrap px-4 py-3 text-right text-xs text-portal-muted">
                                                {timestamp.format(r.order?.paidAt ?? r.created_at)}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        )}
                    </div>
                    <nav
                        aria-label={m.pagination}
                        className="flex items-center justify-end gap-2 text-sm text-portal-muted"
                    >
                        {page > 1 && (
                            <Link
                                href={pageHref(page - 1, customer)}
                                aria-label={m.previous}
                                title={m.previous}
                                className="rounded-md border border-portal-line p-2 hover:bg-portal-soft"
                            >
                                <ChevronLeft size={16} aria-hidden="true" />
                            </Link>
                        )}
                        <span className="tabular-nums">
                            {page} / {Math.max(1, Math.ceil(data.total / pageSize))}
                        </span>
                        {page * pageSize < data.total && (
                            <Link
                                href={pageHref(page + 1, customer)}
                                aria-label={m.next}
                                title={m.next}
                                className="rounded-md border border-portal-line p-2 hover:bg-portal-soft"
                            >
                                <ChevronRight size={16} aria-hidden="true" />
                            </Link>
                        )}
                    </nav>
                </>
            )}
        </div>
    );
}
