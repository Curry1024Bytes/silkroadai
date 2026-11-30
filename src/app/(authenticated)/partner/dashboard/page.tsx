import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import Link from 'next/link';
import { getCurrentUser } from '@/lib/auth/session';
import { getMessages } from '@/lib/i18n/server';
import { partnerMessages } from '@/lib/i18n/messages/partner';
import { prisma } from '@/lib/db';
import {
    getPartnerOperatingBalance,
    listPartnerActivity,
    readPartnerActivityFilters,
} from '@/lib/partner/operating-activity';

export const dynamic = 'force-dynamic';
export async function generateMetadata() {
    const m = await getMessages(partnerMessages);
    return { title: m.dashboard.title };
}

async function getSessionUser() {
    const h = await headers();
    const cookie = h.get('cookie') || '';
    const req = new NextRequest('http://internal/partner/dashboard', { method: 'GET', headers: { cookie } });
    return getCurrentUser(req);
}

export default async function PartnerDashboardPage() {
    const user = await getSessionUser();
    if (!user?.tenant_id) return null;
    const m = await getMessages(partnerMessages);

    const filters = readPartnerActivityFilters(new URLSearchParams({ page_size: '5' }))!;
    const [balance, activity, customerCount] = await Promise.all([
        getPartnerOperatingBalance(user.tenant_id),
        listPartnerActivity(user.tenant_id, filters),
        prisma.user.count({ where: { tenant_id: user.tenant_id, role: 'customer' } }),
    ]);

    const shortcuts = [
        { href: '/partner/onboarding', label: m.nav.onboarding },
        { href: '/partner/pricing', label: m.nav.pricing },
        { href: '/partner/customers', label: m.nav.customers },
        { href: '/partner/earnings', label: m.nav.earnings },
        { href: '/partner/wallet', label: m.nav.wallet },
        { href: '/partner/domain', label: m.nav.domain },
        { href: '/partner/brand', label: m.nav.brand },
    ];

    return (
        <div className="mx-auto max-w-4xl space-y-6 p-6">
            <h1 className="text-2xl font-bold text-portal-ink">{m.dashboard.title}</h1>

            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                <div className="rounded-xl border border-portal-line bg-portal-panel p-5">
                    <p className="text-sm text-portal-muted">{m.dashboard.balance}</p>
                    <p className="mt-1 break-all text-xl font-bold tabular-nums text-brand-accent">
                        ¥{balance.availableCny}
                    </p>
                </div>
                <div className="rounded-xl border border-portal-line bg-portal-panel p-5">
                    <p className="text-sm text-portal-muted">{m.dashboard.reserved}</p>
                    <p className="mt-1 break-all text-xl font-bold tabular-nums text-portal-ink">
                        ¥{balance.reservedCny}
                    </p>
                </div>
                <div className="rounded-xl border border-portal-line bg-portal-panel p-5">
                    <p className="text-sm text-portal-muted">{m.dashboard.totalEarned}</p>
                    <p className="mt-1 break-all text-xl font-bold tabular-nums text-portal-ink">
                        ¥{activity.totals.profitCny}
                    </p>
                </div>
                <div className="rounded-xl border border-portal-line bg-portal-panel p-5">
                    <p className="text-sm text-portal-muted">{m.dashboard.customers}</p>
                    <p className="mt-1 text-2xl font-bold text-portal-ink">{customerCount}</p>
                </div>
            </div>

            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                {shortcuts.map(({ href, label }) => (
                    <Link
                        key={href}
                        href={href}
                        className="flex h-16 items-center justify-center rounded-xl border border-portal-line bg-portal-canvas text-sm font-medium text-portal-ink hover:bg-portal-soft"
                    >
                        {label}
                    </Link>
                ))}
            </div>

            {activity.rows.length > 0 && (
                <div className="rounded-xl border border-portal-line bg-portal-panel p-5">
                    <h2 className="mb-4 text-sm font-semibold text-portal-ink">{m.dashboard.recent}</h2>
                    <div className="space-y-2">
                        {activity.rows.map((row) => (
                            <div
                                key={row.newapi_log_id}
                                className="flex flex-wrap items-baseline justify-between gap-2 text-sm"
                            >
                                <span className="break-all text-xs text-portal-muted">
                                    {row.request.user_label} · {row.request.model}
                                </span>
                                <span className="tabular-nums text-portal-ink">¥{row.wholesale_cny.toString()}</span>
                                <time className="text-xs text-portal-subtle" dateTime={row.occurred_at.toISOString()}>
                                    {row.occurred_at.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}
                                </time>
                            </div>
                        ))}
                    </div>
                    <Link href="/partner/earnings" className="mt-3 block text-xs text-brand-accent hover:underline">
                        {m.dashboard.viewAll}
                    </Link>
                </div>
            )}
        </div>
    );
}
