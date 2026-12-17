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
import { findOpenPartnerActivation } from '@/lib/order/open-partner-activation';
import { getMethodSingleLimit } from '@/lib/order/limits';
import { getEnabledPaymentTypes } from '@/lib/payment/resolve-enabled-types';
import {
    PARTNER_ACTIVATION_AMOUNT,
    PARTNER_OFFLINE_PAYMENT,
    supportsPartnerFundingPayment,
} from '@/lib/order/partner-types';
import { PayForm } from '../pay/pay-form';
import { CancelApplication } from './cancel-application';
import { ActivationWatcher } from './activation-watcher';

export const dynamic = 'force-dynamic';

export default async function BecomePartnerPage() {
    const [h, tenant, locale] = await Promise.all([headers(), getCurrentTenant(), getLocale()]);
    if (tenant.id !== PLATFORM_TENANT_ID) redirect('/login');
    const user = await getCurrentUser(new NextRequest('http://internal/become-partner', { headers: h }));
    if (!user) redirect('/login?next=%2Fbecome-partner');

    const owned = await prisma.tenant.findUnique({
        where: { partner_owner_id: user.id },
        select: { id: true, status: true },
    });
    if (user.status === 'active' && user.role === 'staff' && owned?.status === 'active' && owned.id === user.tenant_id)
        redirect('/partner/onboarding');
    const isApplicant = !owned && isPartnerApplicant(user);
    const canApply = isApplicant && (await canCreatePartnerActivation(user.id));
    const applicantOrder = isApplicant ? await findOpenPartnerActivation(user.id) : null;
    let enabledTypes: string[] = [];
    if (canApply && !applicantOrder) {
        enabledTypes = (await getEnabledPaymentTypes().catch(() => [])).filter(supportsPartnerFundingPayment);
        const limits = await Promise.all(enabledTypes.map((type) => getMethodSingleLimit(type).catch(() => -1)));
        enabledTypes = enabledTypes.filter((_, i) => limits[i] === 0 || limits[i] >= PARTNER_ACTIVATION_AMOUNT);
    }

    const en = locale === 'en';
    const heading = en ? 'Become a white-label partner' : '开通白标代理';
    const steps = en
        ? ['Activate partnership', 'Connect your website domain', 'Prepare models and retail prices']
        : ['付款开通代理', '接入网站域名', '准备模型并设置零售价'];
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
        <main className="mx-auto w-full max-w-xl px-5 py-10 text-ink sm:py-12">
            {isApplicant && <ActivationWatcher accountId={user.id} />}
            <Link href="/" className={linkClass}>
                {en ? 'Back to home' : '返回主站首页'}
            </Link>
            <h1 className="mt-5 text-2xl font-semibold">{heading}</h1>
            <p className="mt-2 break-all text-sm text-muted-ink">{user.email}</p>
            <ol aria-label={en ? 'Partner setup progress' : '代理开通进度'} className="my-6 grid gap-2 sm:grid-cols-3">
                {steps.map((step, index) => (
                    <li
                        key={step}
                        aria-current={index === 0 ? 'step' : undefined}
                        className={`flex items-center gap-2 rounded-lg border px-3 py-2.5 text-sm ${
                            index === 0
                                ? 'border-navy bg-paper-muted font-semibold text-navy'
                                : 'border-brand-border text-muted-ink'
                        }`}
                    >
                        <span aria-hidden="true" className="tabular-nums">
                            {index + 1}
                        </span>
                        {step}
                    </li>
                ))}
            </ol>
            {canApply || applicantOrder ? (
                <div className="space-y-5 rounded-xl border border-brand-border bg-surface p-5 sm:p-6">
                    <p className="text-2xl font-medium tabular-nums">¥2,000.00</p>
                    <p className="text-sm text-muted-ink">
                        {en
                            ? 'Sell models under your own domain and brand. The full ¥2,000 becomes your operating balance once payment is confirmed.'
                            : '用自己的域名和品牌销售模型。开通后，¥2,000 全额计入代理运营余额。'}
                    </p>
                    {(!applicantOrder || offline) && (
                        <p className="text-sm text-muted-ink">
                            {en
                                ? `For offline payment, contact support on WeChat (${SUPPORT_WECHAT}) with your account email. This page advances once staff activates your account.`
                                : `线下付款请联系微信客服 ${SUPPORT_WECHAT}，并告知你的账号邮箱。后台确认开通后，本页会自动进入下一步。`}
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
                    {en ? 'White-label enrollment is unavailable for this account.' : '当前账号暂无法开通白标代理。'}
                </p>
            )}
        </main>
    );
}
