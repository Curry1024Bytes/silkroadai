import { redirectIfDemo } from '@/lib/partner/demo-page';
import { tenantPageTitle } from '@/lib/tenant/metadata';
import { Amount } from '../report-ui';
import Link from 'next/link';
import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { Wallet } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { getAdminUser } from '@/lib/admin/auth';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { prisma } from '@/lib/db';
import { intlLocale } from '@/lib/i18n';
import { partnerMessages } from '@/lib/i18n/messages/partner';
import { getLocale, getMessages } from '@/lib/i18n/server';
import { partnerPageNumber } from '@/lib/partner/customers';
import { getPartnerOwnerBalanceTransfer } from '@/lib/partner/owner-balance-transfer';
import {
    getPartnerOperatingBalance,
    listPartnerFunding,
    listUnconfirmedPartnerRequests,
} from '@/lib/partner/operating-activity';
import { BIZ_TZ_NAME } from '@/lib/time/biz-day';
import { getAppUrl } from '@/lib/url/app-url';

export const dynamic = 'force-dynamic';
export async function generateMetadata() {
    const m = await getMessages(partnerMessages);
    return { title: await tenantPageTitle(m.wallet.title) };
}

const columnClass = 'px-3 py-2 text-left font-medium';

export default async function PartnerWalletPage({
    searchParams,
}: {
    searchParams: Promise<{ page?: string | string[]; unconfirmed_page?: string | string[] }>;
}) {
    await redirectIfDemo('wallet');
    const h = await headers();
    const user = await getAdminUser(new NextRequest('http://internal/partner/wallet', { headers: h }));
    if (!user?.tenant_id || user.tenant_id === PLATFORM_TENANT_ID) return null;
    const { tenant_id: tenantId } = user;
    const { page: pageParam, unconfirmed_page: unconfirmedParam } = await searchParams;
    const page = partnerPageNumber(typeof pageParam === 'string' ? pageParam : undefined);
    const unconfirmedPage = partnerPageNumber(typeof unconfirmedParam === 'string' ? unconfirmedParam : undefined);
    const [m, locale, balance, funding, unconfirmed, withdrawals] = await Promise.all([
        getMessages(partnerMessages),
        getLocale(),
        getPartnerOperatingBalance(tenantId),
        listPartnerFunding(tenantId, page, 25),
        listUnconfirmedPartnerRequests(tenantId, unconfirmedPage, 25),
        prisma.partnerWithdrawal.findMany({
            where: { tenant_id: tenantId },
            orderBy: { created_at: 'desc' },
            take: 20,
            select: {
                id: true,
                amount_cny: true,
                status: true,
                admin_note: true,
                created_at: true,
                processed_at: true,
            },
        }),
    ]);
    const isOwner = balance.ownerId === user.id;
    const balanceTransfer = isOwner ? await getPartnerOwnerBalanceTransfer(tenantId, user.id) : null;
    const balanceTransferStatus =
        balanceTransfer?.status === 'completed' || balanceTransfer?.status === 'debited'
            ? balanceTransfer.status
            : 'debit_pending';
    const fmt = new Intl.DateTimeFormat(intlLocale(locale), {
        timeZone: BIZ_TZ_NAME,
        dateStyle: 'short',
        timeStyle: 'medium',
    });
    const showDate = (date: Date | null) =>
        date ? <time dateTime={date.toISOString()}>{fmt.format(date)}</time> : '—';
    const walletPage = (fundingPage: number, waitingPage: number) =>
        `/partner/wallet?${new URLSearchParams({ page: String(fundingPage), unconfirmed_page: String(waitingPage) })}`;

    return (
        <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <h1 className="text-2xl font-bold text-portal-ink">{m.wallet.title}</h1>
                {balance.active && isOwner && (
                    <Button href={new URL('/pay', getAppUrl()).toString()} size="sm">
                        <Wallet size={16} aria-hidden="true" />
                        {m.wallet.fund}
                    </Button>
                )}
            </div>
            <dl className="partner-metrics partner-funds">
                {[
                    [m.wallet.available, balance.availableCny],
                    [m.wallet.reserved, balance.reservedCny],
                    [m.wallet.balance, balance.balanceCny],
                ].map(([label, value]) => (
                    <div key={label} className="min-w-0">
                        <dt className="text-sm text-portal-muted">{label}</dt>
                        <dd className="mt-1 break-all text-xl font-semibold tabular-nums text-portal-ink">
                            <Amount value={value} />
                        </dd>
                    </div>
                ))}
            </dl>

            {balanceTransfer && (balanceTransfer.status !== 'completed' || balanceTransfer.amount_cny.gt(0)) && (
                <section className="rounded-lg border border-portal-line bg-portal-panel px-4 py-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <h2 className="text-sm font-medium text-portal-ink">{m.wallet.personalBalanceTransfer}</h2>
                        <p className="text-sm font-semibold tabular-nums text-portal-ink">
                            ¥
                            {balanceTransfer.amount_cny.toFixed(
                                Math.max(2, balanceTransfer.amount_cny.decimalPlaces()),
                            )}
                        </p>
                    </div>
                    <p className="mt-1 text-sm text-portal-muted">
                        {m.wallet.balanceTransferStatus[balanceTransferStatus]}
                        {balanceTransfer.completed_at && <> · {showDate(balanceTransfer.completed_at)}</>}
                    </p>
                </section>
            )}

            {(unconfirmed.total > 0 || unconfirmedPage > 1) && (
                <section className="space-y-3">
                    <div className="flex flex-wrap items-baseline gap-2">
                        <h2 id="unconfirmed-requests" className="font-semibold text-portal-ink">
                            {m.wallet.unconfirmed}
                        </h2>
                        <span className="text-sm tabular-nums text-portal-muted">
                            {m.wallet.unconfirmedCount(unconfirmed.total)}
                        </span>
                    </div>
                    <div className="partner-panel overflow-x-auto">
                        <table aria-labelledby="unconfirmed-requests" className="w-full text-sm">
                            <thead className="border-b border-portal-line bg-portal-soft text-portal-muted">
                                <tr>
                                    {[
                                        m.wallet.calledAt,
                                        m.earnings.customer,
                                        m.earnings.model,
                                        m.wallet.reserved,
                                        m.wallet.requestId,
                                        m.wallet.upstreamRequestId,
                                    ].map((heading) => (
                                        <th key={heading} scope="col" className={`${columnClass} whitespace-nowrap`}>
                                            {heading}
                                        </th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {unconfirmed.rows.map((row) => (
                                    <tr key={row.id} className="border-b border-portal-line/50 last:border-0">
                                        <td className="whitespace-nowrap px-3 py-2 text-xs text-portal-muted">
                                            {showDate(row.created_at)}
                                        </td>
                                        <td className="min-w-28 break-all px-3 py-2">{row.user_label}</td>
                                        <td className="min-w-28 break-all px-3 py-2">{row.model}</td>
                                        <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                                            ¥{row.reserved_cny.toString()}
                                        </td>
                                        <td className="min-w-40 break-all px-3 py-2 font-mono text-xs">{row.id}</td>
                                        <td className="min-w-40 break-all px-3 py-2 font-mono text-xs">
                                            {row.newapi_request_id ?? '—'}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    {(unconfirmedPage > 1 || unconfirmedPage * unconfirmed.pageSize < unconfirmed.total) && (
                        <nav aria-label={m.wallet.unconfirmed} className="flex justify-end gap-4 text-sm">
                            {unconfirmedPage > 1 && (
                                <Link href={walletPage(page, unconfirmedPage - 1)} className="underline">
                                    {m.customers.previous}
                                </Link>
                            )}
                            {unconfirmedPage * unconfirmed.pageSize < unconfirmed.total && (
                                <Link href={walletPage(page, unconfirmedPage + 1)} className="underline">
                                    {m.customers.next}
                                </Link>
                            )}
                        </nav>
                    )}
                </section>
            )}

            <section className="space-y-3">
                <h2 className="font-semibold text-portal-ink">{m.wallet.funding}</h2>
                <div className="partner-panel overflow-x-auto">
                    <table className="w-full text-sm">
                        <thead className="border-b border-portal-line bg-portal-soft text-portal-muted">
                            <tr>
                                <th scope="col" className={columnClass}>
                                    {m.customers.order}
                                </th>
                                <th scope="col" className={columnClass}>
                                    {m.wallet.fundingType}
                                </th>
                                <th scope="col" className={columnClass}>
                                    {m.wallet.colAmount}
                                </th>
                                <th scope="col" className={columnClass}>
                                    {m.wallet.creditedAt}
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {funding.rows.map((row) => (
                                <tr key={row.id} className="border-b border-portal-line/50 last:border-0">
                                    <td className="min-w-40 max-w-64 break-all px-3 py-2 font-mono text-xs">
                                        {row.id}
                                    </td>
                                    <td className="min-w-24 px-3 py-2">
                                        {row.orderType === 'partner_activation' ? m.wallet.activation : m.wallet.topup}
                                    </td>
                                    <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                                        ¥{row.amount.toString()}
                                    </td>
                                    <td className="whitespace-nowrap px-3 py-2 text-xs text-portal-muted">
                                        {showDate(row.completedAt ?? row.paidAt)}
                                    </td>
                                </tr>
                            ))}
                            {funding.rows.length === 0 && (
                                <tr>
                                    <td colSpan={4} className="p-6 text-center text-portal-muted">
                                        {m.wallet.emptyFunding}
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>
                {(page > 1 || page * funding.pageSize < funding.total) && (
                    <nav aria-label={m.wallet.funding} className="flex justify-end gap-4 text-sm">
                        {page > 1 && (
                            <Link href={walletPage(page - 1, unconfirmedPage)} className="underline">
                                {m.customers.previous}
                            </Link>
                        )}
                        {page * funding.pageSize < funding.total && (
                            <Link href={walletPage(page + 1, unconfirmedPage)} className="underline">
                                {m.customers.next}
                            </Link>
                        )}
                    </nav>
                )}
            </section>

            {withdrawals.length > 0 && (
                <section className="space-y-3">
                    <h2 className="font-semibold text-portal-ink">{m.wallet.history}</h2>
                    <div className="partner-panel overflow-x-auto">
                        <table className="w-full text-sm">
                            <thead className="border-b border-portal-line bg-portal-soft text-portal-muted">
                                <tr>
                                    {[
                                        m.wallet.colAmount,
                                        m.wallet.colStatus,
                                        m.wallet.colTime,
                                        m.wallet.colProcessed,
                                        m.wallet.colNote,
                                    ].map((heading) => (
                                        <th key={heading} scope="col" className={columnClass}>
                                            {heading}
                                        </th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {withdrawals.map((row) => (
                                    <tr key={row.id} className="border-b border-portal-line/50 last:border-0">
                                        <td className="px-3 py-2 tabular-nums">¥{row.amount_cny.toString()}</td>
                                        <td className="px-3 py-2">
                                            {m.wallet.status[row.status as keyof typeof m.wallet.status] ?? row.status}
                                        </td>
                                        <td className="whitespace-nowrap px-3 py-2 text-xs text-portal-muted">
                                            {showDate(row.created_at)}
                                        </td>
                                        <td className="whitespace-nowrap px-3 py-2 text-xs text-portal-muted">
                                            {showDate(row.processed_at)}
                                        </td>
                                        <td className="break-all px-3 py-2 text-xs text-portal-muted">
                                            {row.admin_note ?? '—'}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </section>
            )}
        </div>
    );
}
