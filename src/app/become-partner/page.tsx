import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth/session';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { getCurrentTenant } from '@/lib/tenant/resolve';
import { prisma } from '@/lib/db';
import { getLocale } from '@/lib/i18n/server';
import { SUPPORT_WECHAT } from '@/lib/public-config';
import { buildOrderResultUrl, createOrderStatusAccessToken } from '@/lib/order/status-access';
import { isPartnerApplicant } from '@/lib/order/partner-funding';
import { canCreatePartnerActivation } from '@/lib/order/partner-activation-access';
import { getMethodSingleLimit } from '@/lib/order/limits';
import { getEnabledPaymentTypes } from '@/lib/payment/resolve-enabled-types';
import {
    PARTNER_ACTIVATION_AMOUNT,
    PARTNER_ACTIVATION_OPEN_STATUSES,
    PARTNER_OFFLINE_PAYMENT,
    supportsPartnerFundingPayment,
} from '@/lib/order/partner-types';
import { PayForm } from '../pay/pay-form';
import { CancelApplication } from './cancel-application';

export const dynamic = 'force-dynamic';

export default async function BecomePartnerPage() {
    const [h, tenant, locale] = await Promise.all([headers(), getCurrentTenant(), getLocale()]);
    if (tenant.id !== PLATFORM_TENANT_ID) redirect('/login');
    const user = await getCurrentUser(new NextRequest('http://internal/become-partner', { headers: h }));
    if (!user) redirect('/login?next=%2Fbecome-partner');

    const owned = await prisma.tenant.findUnique({
        where: { partner_owner_id: user.id },
        select: { id: true, prepaid_balance_cny: true, status: true },
    });
    const isOwner = !!owned && owned.id === user.tenant_id;
    const isApplicant = !owned && isPartnerApplicant(user);
    const canApply = isApplicant && canCreatePartnerActivation(user.id);
    const applicantOrder = isApplicant
        ? await prisma.order.findFirst({
              where: {
                  user_id: user.id,
                  orderType: 'partner_activation',
                  status: { in: [...PARTNER_ACTIVATION_OPEN_STATUSES] },
              },
              orderBy: { createdAt: 'desc' },
              select: { id: true, status: true, paymentType: true, qrCode: true, payUrl: true, paidAt: true },
          })
        : null;
    let enabledTypes: string[] = [];
    if ((canApply && !applicantOrder) || (isOwner && owned.status === 'active')) {
        enabledTypes = (await getEnabledPaymentTypes().catch(() => [])).filter(supportsPartnerFundingPayment);
        if (canApply) {
            const limits = await Promise.all(enabledTypes.map((type) => getMethodSingleLimit(type).catch(() => -1)));
            enabledTypes = enabledTypes.filter((_, i) => limits[i] === 0 || limits[i] >= PARTNER_ACTIVATION_AMOUNT);
        }
    }

    const en = locale === 'en';
    const heading = isOwner
        ? en
            ? 'Partner operating balance'
            : '代理运营余额'
        : en
          ? 'Become a partner'
          : '成为代理';
    const linkClass = 'font-medium text-navy underline underline-offset-4';
    const offline = applicantOrder?.paymentType === PARTNER_OFFLINE_PAYMENT;
    const pending = applicantOrder?.status === 'PENDING';
    const orderUrl =
        applicantOrder && !(offline && pending)
            ? pending && applicantOrder.qrCode
                ? `/pay/qr?${new URLSearchParams({ orderId: applicantOrder.id, t: createOrderStatusAccessToken(applicantOrder.id, user.id) })}`
                : pending && applicantOrder.payUrl
                  ? applicantOrder.payUrl
                  : `/pay/result${new URL(buildOrderResultUrl('http://internal', applicantOrder.id, user.id)).search}`
            : null;

    return (
        <main className="mx-auto w-full max-w-lg px-5 py-12 text-ink">
            <Link href="/" className={linkClass}>
                {en ? 'Back to home' : '返回主站首页'}
            </Link>
            <h1 className="mt-5 text-2xl font-semibold">{heading}</h1>
            <p className="mt-2 break-all text-sm text-muted-ink">{user.email}</p>
            {isOwner ? (
                <div className="mt-6 space-y-5">
                    <p className="text-2xl font-medium tabular-nums">¥{owned.prepaid_balance_cny.toFixed(4)}</p>
                    <Link href="/partner/dashboard" className={linkClass}>
                        {en ? 'Partner dashboard' : '进入代理后台'}
                    </Link>
                    {owned.status === 'active' && (
                        <PayForm enabledPaymentTypes={enabledTypes} orderType="partner_balance" />
                    )}
                </div>
            ) : canApply || applicantOrder ? (
                <div className="mt-6 space-y-5">
                    <p className="text-2xl font-medium tabular-nums">¥2,000.00</p>
                    <p className="text-sm text-muted-ink">
                        {en
                            ? 'The full amount becomes your spendable partner balance once payment is confirmed.'
                            : '确认收款后，开通资格，¥2,000 全额计入代理运营余额。'}
                    </p>
                    {(!applicantOrder || offline) && (
                        <p className="text-sm text-muted-ink">
                            {en
                                ? `For offline payment, contact support on WeChat (${SUPPORT_WECHAT}) with your account email.`
                                : `线下付款请联系微信客服 ${SUPPORT_WECHAT}，并告知你的账号邮箱。`}
                        </p>
                    )}
                    {applicantOrder ? (
                        <section
                            className="space-y-3 border-t border-brand-border pt-4 text-sm"
                            aria-label={en ? 'Current application' : '当前申请'}
                        >
                            {!offline && (
                                <p>
                                    {en ? 'Order' : '申请单号'}{' '}
                                    <span className="select-all break-all font-mono">{applicantOrder.id}</span>
                                </p>
                            )}
                            {applicantOrder.paidAt && (
                                <p>
                                    {en
                                        ? 'Payment received. Contact support if activation is delayed.'
                                        : '已收到付款。如长时间未开通，请联系客服。'}
                                </p>
                            )}
                            {orderUrl && (
                                <Link href={orderUrl} className={linkClass}>
                                    {pending
                                        ? en
                                            ? 'Continue payment'
                                            : '继续支付'
                                        : en
                                          ? 'View order status'
                                          : '查看订单状态'}
                                </Link>
                            )}
                            {pending && <CancelApplication orderId={applicantOrder.id} locale={locale} />}
                        </section>
                    ) : canApply && enabledTypes.length > 0 ? (
                        <PayForm
                            enabledPaymentTypes={enabledTypes}
                            orderType="partner_activation"
                            fixedAmount={PARTNER_ACTIVATION_AMOUNT}
                        />
                    ) : null}
                </div>
            ) : (
                <p className="mt-6 text-sm text-muted-ink">
                    {en ? 'This account is ineligible for partner activation.' : '当前账号无法开通代理资格。'}
                </p>
            )}
        </main>
    );
}
