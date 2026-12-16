import { tenantPageTitle } from '@/lib/tenant/metadata';
/**
 * /dashboard — 客户控制台三合一 (overview + balance + usage on one page,
 * new-api 看板 风格). Replaces the separate /balance + /usage pages, which now
 * 307-redirect here.
 *
 * Sections (all in one scroll, period tabs drive the period-scoped ones):
 *   1. 汇总卡 ×5    — 当前余额 / 历史消费 / 请求次数 / 统计 Tokens / 本期消费
 *   2. 模型消耗分布 — recharts stacked bar by model over time (ModelConsumptionChart)
 *   3. 按模型 Top N — per-model % breakdown (preserved from /usage)
 *   4. 调用明细     — per-call table: 时间/模型/时长/token/¥/结果 (CallDetailTable) — the
 *                     customer's core ask; pulls type=2 (成功) + type=5 (失败) merged
 *   5. 余额提醒设置 — threshold form (preserved from /balance)
 *   6. 充值流水     — recharge history (preserved from /balance)
 *   7. 代理推广卡   — reseller promo (preserved from old /dashboard)
 *
 * ⚠️ Balance/spend ALWAYS go through getCustomerBalance (P4c-3.5 fork: portal
 *    mode reads Account ¥ ledger, newapi mode reads quota). Never read new-api
 *    quota directly as balance.
 *
 * Streaming(P1 — 2026-08-29):本文件只是快壳 —— 只 await 本地 DB(充值
 * 流水 / reseller),立即渲染标题 / tabs / 表单 / 流水;慢区块(余额卡 +
 * 用量卡 / 图表 / 调用明细,依赖跨机 new-api)在 sections.tsx,由这里
 * kick off 共享 promise 后包 <Suspense> 流式补入。
 *
 * Resilience: balance, the usage aggregate, and the per-call log fetches are
 * independent — one failing degrades only its own section (暂无数据 / empty
 * state), never the whole page.
 */
import { getLocale } from '@/lib/i18n/server';
import { pickMessages, intlLocale } from '@/lib/i18n';
import { dashboardMessages } from '@/lib/i18n/messages/dashboard';
import { Suspense } from 'react';
import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth/session';
import { prisma } from '@/lib/db';
import { Button } from '@/components/ui/Button';
import { CreditCard, History as HistoryIcon, ReceiptText } from 'lucide-react';
import { EmptyState } from '@/components/ui/EmptyState';
import { fetchResellerStatus, type ResellerStatusSnap } from '@/lib/reseller/fetch-status';
import { ResellerPromoCard } from '@/components/reseller/ResellerPromoCard';
import { getCustomerMenuSettings, isReferralProgramEnabled } from '@/lib/partner-programs';
import { getOwnedPartnerOperatingBalance } from '@/lib/partner/operating-activity';
import { getCustomerProvisioningStatus } from '@/lib/auth/customer-provisioning-queue';
import { CustomerProvisioningNotice } from '@/components/CustomerProvisioningNotice';
import { parsePeriod } from './period';
import { PeriodTabs } from './period-tabs';
import { BalanceAlertForm } from './balance-alert-form';
import { BalanceNotices, loadBalanceData, loadUsageData, StatCardSkeletons, UsageBodySkeleton } from './sections';

export const dynamic = 'force-dynamic';
export async function generateMetadata() {
    return { title: await tenantPageTitle(pickMessages(dashboardMessages, await getLocale()).pageTitle) };
}

const HISTORY_LIMIT = 10;

async function getSessionUser() {
    const h = await headers();
    const cookie = h.get('cookie') || '';
    const req = new NextRequest('http://internal/dashboard', { method: 'GET', headers: { cookie } });
    return getCurrentUser(req);
}

import { PortalBalance, PortalUsageStats, PortalUsageBody } from './portal-sections';
export default async function DashboardPage({
    searchParams,
}: {
    searchParams?: Promise<Record<string, string | string[] | undefined>>;
} = {}) {
    const user = await getSessionUser();
    // Layout already gated; this is just TS narrowing.
    if (!user) return null;

    const locale = await getLocale();
    const m = pickMessages(dashboardMessages, locale);
    const params = (await searchParams) ?? {};
    const period = parsePeriod(params.period);
    const periodLabel = m.periods[period];
    const ownerBalance = await getOwnedPartnerOperatingBalance(user);
    const displayName = user.nickname || user.email.split('@')[0];
    let newapiUserId = user.newapi_user_id;
    let newapiUsername = user.newapi_username;

    if (!ownerBalance && user.billing_mode === 'newapi' && (newapiUserId == null || newapiUsername == null)) {
        const provisioning = await getCustomerProvisioningStatus(user.id).catch((err) => {
            console.warn(`[dashboard] provisioning status fetch failed for user ${user.id}:`, err);
            return null;
        });
        // The background worker commits the account linkage and completed job
        // together. Re-read the linkage if our session snapshot preceded that commit.
        if (provisioning?.status === 'completed') {
            const linked = await prisma.user.findUnique({
                where: { id: user.id },
                select: { newapi_user_id: true, newapi_username: true },
            });
            newapiUserId = linked?.newapi_user_id ?? null;
            newapiUsername = linked?.newapi_username ?? null;
        }
        if (provisioning && (newapiUserId == null || newapiUsername == null)) {
            return (
                <section className="space-y-8">
                    <div>
                        <p className="m-0 mb-2 text-xs font-semibold text-brand-accent">{m.portal.overview}</p>
                        <h1 className="m-0 font-display text-[28px] font-semibold leading-tight text-portal-ink">
                            {m.welcome(displayName)}
                        </h1>
                        <p className="m-0 mt-2 text-sm text-portal-muted">{m.portal.subtitle}</p>
                    </div>
                    <CustomerProvisioningNotice
                        status={provisioning.status}
                        nextAttemptAt={provisioning.nextAttemptAt?.toISOString() ?? null}
                    />
                </section>
            );
        }
    }

    // Kick off 慢请求但【不 await】—— 壳只等下面的本地 DB;两个共享
    // promise 分别喂给多个 <Suspense> 区块(一次 fetch,多处消费),数据到
    // 了各区块独立流入。loader 永不 reject(resolve 带 error 标记的形状),
    // 一处失败不会炸掉共享它的其他 boundary。
    const balanceData = ownerBalance ? null : loadBalanceData(user.id);
    const usageData = loadUsageData({
        portalUserId: user.id,
        newapiUserId,
        newapiUsername,
        period,
        locale,
    });

    // ── 快壳数据:本地 DB 一波并行(fetchResellerStatus 与 layout 同请求
    // React.cache 去重,通常零成本)。失败降级为区块空态,不拖垮整页。 ──
    const [historySettled, resellerSettled, referralSettled, menuSettings] = await Promise.allSettled([
        prisma.rechargeLog.findMany({
            where: { user_id: user.id },
            orderBy: { created_at: 'desc' },
            take: HISTORY_LIMIT,
            select: { id: true, order_id: true, amount: true, source: true, created_at: true },
        }),
        fetchResellerStatus(user.id),
        isReferralProgramEnabled(),
        getCustomerMenuSettings(),
    ]);
    const history = historySettled.status === 'fulfilled' ? historySettled.value : [];
    if (historySettled.status === 'rejected') {
        console.warn(`[dashboard] rechargeLog history fetch failed for user ${user.id}:`, historySettled.reason);
    }
    const resellerSnap: ResellerStatusSnap =
        resellerSettled.status === 'fulfilled' ? resellerSettled.value : { status: null, isReseller: false };
    if (resellerSettled.status === 'rejected') {
        console.warn(`[dashboard] fetchResellerStatus failed for user ${user.id}:`, resellerSettled.reason);
    }

    return (
        <section className="space-y-8">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
                <div>
                    <p className="m-0 mb-2 text-xs font-semibold text-brand-accent">{m.portal.overview}</p>
                    <h1 className="m-0 font-display text-[28px] font-semibold leading-tight text-portal-ink">
                        {m.welcome(displayName)}
                    </h1>
                    <p className="m-0 mt-2 text-sm text-portal-muted">{m.portal.subtitle}</p>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                    <PeriodTabs active={period} />
                    {ownerBalance?.active !== false && (
                        <Button href="/pay" size="md">
                            <CreditCard size={17} strokeWidth={1.8} aria-hidden="true" />
                            {ownerBalance ? m.portal.operatingTopUp : m.portal.topUp}
                        </Button>
                    )}
                </div>
            </div>

            {balanceData && (
                <Suspense fallback={null}>
                    <BalanceNotices locale={locale} data={balanceData} />
                </Suspense>
            )}
            <div className="grid gap-4 lg:grid-cols-12">
                <Suspense
                    fallback={
                        <div className="lg:col-span-4">
                            <StatCardSkeletons count={1} />
                        </div>
                    }
                >
                    <PortalBalance locale={locale} data={balanceData} operating={ownerBalance} />
                </Suspense>
                <Suspense
                    fallback={
                        <div className="lg:col-span-8">
                            <StatCardSkeletons count={3} />
                        </div>
                    }
                >
                    <PortalUsageStats locale={locale} data={usageData} periodLabel={periodLabel} />
                </Suspense>
            </div>
            <Suspense fallback={<UsageBodySkeleton locale={locale} periodLabel={periodLabel} />}>
                <PortalUsageBody locale={locale} data={usageData} periodLabel={periodLabel} />
            </Suspense>
            <div className="grid items-start gap-4 xl:grid-cols-2">
                <BalanceAlertForm
                    operating={!!ownerBalance}
                    initialThreshold={
                        user.balance_alert_threshold_cny != null ? Number(user.balance_alert_threshold_cny) : 10
                    }
                />

                {(!ownerBalance || history.length > 0) && (
                    <section className="overflow-hidden rounded-lg border border-portal-line bg-portal-panel shadow-portal">
                        <div className="flex items-start justify-between gap-4 border-b border-portal-line px-5 py-4 sm:px-6">
                            <div>
                                <div className="flex items-center gap-2">
                                    <ReceiptText
                                        size={17}
                                        className="text-portal-gold"
                                        strokeWidth={1.8}
                                        aria-hidden="true"
                                    />
                                    <h2 className="m-0 font-display text-base font-semibold text-portal-ink">
                                        {ownerBalance ? m.portal.personalHistory : m.recharge.heading}
                                    </h2>
                                </div>
                                <p className="m-0 mt-1 text-xs text-portal-subtle">
                                    {m.portal.latest} {HISTORY_LIMIT} {m.portal.historyTail}
                                </p>
                            </div>
                            <HistoryIcon
                                size={17}
                                className="mt-0.5 text-portal-subtle"
                                strokeWidth={1.7}
                                aria-hidden="true"
                            />
                        </div>

                        {history.length === 0 ? (
                            <EmptyState
                                title={m.recharge.emptyTitle}
                                body={
                                    <>
                                        {m.portal.firstBefore}
                                        <code className="mx-1 font-mono text-xs">{m.portal.topUp}</code>
                                        {m.portal.firstAfter}
                                    </>
                                }
                                className="min-h-[210px] py-8"
                            />
                        ) : (
                            <div className="overflow-x-auto">
                                <table className="w-full border-collapse">
                                    <thead>
                                        <tr className="bg-portal-soft text-portal-muted">
                                            <th className="border-b border-portal-line px-5 py-2.5 text-left text-xs font-semibold">
                                                {m.recharge.colAmount}
                                            </th>
                                            <th className="border-b border-portal-line px-5 py-2.5 text-left text-xs font-semibold">
                                                {m.recharge.colType}
                                            </th>
                                            <th className="border-b border-portal-line px-5 py-2.5 text-left text-xs font-semibold">
                                                {m.recharge.colOrder}
                                            </th>
                                            <th className="border-b border-portal-line px-5 py-2.5 text-left text-xs font-semibold">
                                                {m.recharge.colTime}
                                            </th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {history.map((row, idx) => {
                                            const isLast = idx === history.length - 1;
                                            const cell = `whitespace-nowrap px-5 py-3 text-sm text-portal-ink ${isLast ? '' : 'border-b border-portal-line'}`;
                                            return (
                                                <tr key={row.id} className="transition-colors hover:bg-portal-soft">
                                                    <td className={`${cell} font-semibold tabular-nums`}>
                                                        ¥{Number(row.amount).toFixed(2)}
                                                    </td>
                                                    <td className={cell}>
                                                        {(m.rechargeSources as Record<string, string>)[row.source] ??
                                                            row.source}
                                                    </td>
                                                    <td className={`${cell} font-mono text-xs text-portal-muted`}>
                                                        {row.order_id ? row.order_id.slice(0, 8) : '—'}
                                                    </td>
                                                    <td className={`${cell} text-portal-muted`}>
                                                        {row.created_at.toLocaleString(intlLocale(locale), {
                                                            timeZone: 'Asia/Shanghai',
                                                        })}
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </section>
                )}
            </div>

            {referralSettled.status === 'fulfilled' &&
                referralSettled.value &&
                menuSettings.status === 'fulfilled' &&
                menuSettings.value.referralMenuVisible &&
                resellerSnap.status !== 'active' && (
                    <ResellerPromoCard sourceStatus={resellerSnap.status === null ? 'none' : resellerSnap.status} />
                )}
        </section>
    );
}
