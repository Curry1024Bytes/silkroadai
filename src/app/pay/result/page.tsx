import { tenantPageTitle } from '@/lib/tenant/metadata';
/**
 * /pay/result — easy-pay (and any other gateway) return-URL landing page.
 *
 * This route is referenced by `buildOrderResultUrl` (W4-1 D2) which hands
 * easypay a returnUrl shaped `?order_id=X&access_token=Y`. After the user pays, easypay
 * redirects them here. The async webhook (`/api/easy-pay/notify`) is what
 * actually credits the balance; this page is just the "we got you back"
 * confirmation. By the time the user lands here the webhook may or may not
 * have fired yet — we render based on Order.status as it stands now and
 * gently warn that balance refresh can lag up to 60s (the W4-2 D6 cache TTL).
 *
 * W5 D2 rewrite: replaces the 347-line W1 client component (Tailwind +
 * polling /api/order-status) with a minimal server component matching the
 * rest of the W4 portal style. The polling UX was for embedded sub2apipay
 * iframes; W4-1 D2 portal users land here in their own tab and a static
 * snapshot is enough.
 */
import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth/session';
import { prisma } from '@/lib/db';
import { getLocale } from '@/lib/i18n/server';
import { pickMessages } from '@/lib/i18n';
import { payMessages } from '@/lib/i18n/messages/pay';
import { isPartnerFundingOrder } from '@/lib/order/partner-types';
import { ORDER_STATUS_ACCESS_QUERY_KEY, verifyOrderStatusAccessToken } from '@/lib/order/status-access';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { getOwnedPartnerOperatingBalance } from '@/lib/partner/operating-activity';
import { ActivationWatcher } from '@/app/become-partner/activation-watcher';

export const dynamic = 'force-dynamic';
export async function generateMetadata() {
    const m = pickMessages(payMessages, await getLocale());
    return { title: await tenantPageTitle(m.result.pageTitle) };
}

const containerStyle: React.CSSProperties = {
    minHeight: '100vh',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: '#f3f6f5',
    padding: 24,
};
const cardStyle: React.CSSProperties = {
    maxWidth: 460,
    width: '100%',
    background: '#fff',
    padding: 32,
    borderRadius: 8,
    boxShadow: '0 2px 8px rgba(0,0,0,0.06)',
    color: '#1d1d1f',
};
const buttonStyle: React.CSSProperties = {
    display: 'inline-block',
    marginTop: 16,
    background: '#0e1715',
    color: '#fff',
    padding: '8px 16px',
    borderRadius: 4,
    fontSize: 13,
    textDecoration: 'none',
};

export default async function PayResultPage({
    searchParams,
}: {
    searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
    const params = (await searchParams) ?? {};
    // Accept either `order_id` (W4-1 D2 buildOrderResultUrl shape) or
    // `out_trade_no` (legacy gateway field). The W4 portal sends order_id;
    // direct-from-gateway redirects sometimes carry out_trade_no.
    const orderIdRaw = params.order_id ?? params.out_trade_no;
    const orderId = typeof orderIdRaw === 'string' ? orderIdRaw : null;
    const { result: m, partner } = pickMessages(payMessages, await getLocale());

    if (!orderId) {
        return (
            <main style={containerStyle}>
                <div style={cardStyle}>
                    <h1 style={{ margin: 0, fontSize: 18, color: '#0e1715' }}>{m.invalidTitle}</h1>
                    <p style={{ margin: '12px 0 0', fontSize: 13, color: '#53645f' }}>{m.invalidBody}</p>
                    <Link href="/" style={buttonStyle}>
                        {m.backHome}
                    </Link>
                </div>
            </main>
        );
    }

    const order = await prisma.order.findUnique({
        where: { id: orderId },
        select: { id: true, status: true, amount: true, orderType: true, tenant_id: true, user_id: true },
    });
    const funding = isPartnerFundingOrder(order?.orderType);
    const protectedOrder = funding || (order?.tenant_id && order.tenant_id !== PLATFORM_TENANT_ID);
    const token = params[ORDER_STATUS_ACCESS_QUERY_KEY];

    if (
        !order ||
        (protectedOrder && !verifyOrderStatusAccessToken(order.id, typeof token === 'string' ? token : null))
    ) {
        return (
            <main style={containerStyle}>
                <div style={cardStyle}>
                    <h1 style={{ margin: 0, fontSize: 18, color: 'var(--color-status-error-text)' }}>
                        {m.notFoundTitle}
                    </h1>
                    <p style={{ margin: '12px 0 0', fontSize: 13, color: '#53645f' }}>{m.notFoundBody}</p>
                    <Link href="/" style={buttonStyle}>
                        {m.backHome}
                    </Link>
                </div>
            </main>
        );
    }

    const activation = order.orderType === 'partner_activation';
    const success = order.status === 'COMPLETED';
    const processing = order.status === 'PAID' || order.status === 'RECHARGING';
    const waitingForActivation = activation && (order.status === 'PENDING' || processing);
    const activationUser = activation
        ? await getCurrentUser(new NextRequest('http://internal/pay/result', { headers: await headers() }))
        : null;
    const ownActivation = activationUser?.id === order.user_id && activationUser?.status === 'active';
    if (ownActivation && (await getOwnedPartnerOperatingBalance(activationUser))?.active)
        redirect('/partner/onboarding');

    const amount = `¥${Number(order.amount).toFixed(2)}`;
    let activationLabel = partner.backToFunding;
    if (!activationUser && (success || waitingForActivation)) activationLabel = partner.activateSignIn;
    else if (success && ownActivation) activationLabel = partner.activateNext;
    const back =
        order.orderType === 'partner_balance'
            ? { href: '/partner/wallet', label: partner.backToWallet }
            : activation
              ? { href: '/become-partner', label: activationLabel }
              : success || processing
                ? { href: '/balance', label: m.backToBalance }
                : { href: '/', label: m.backHome };
    const title = success
        ? m.successTitle
        : processing
          ? m.processingTitle
          : waitingForActivation
            ? partner.activatePendingTitle
            : m.abnormalTitle;
    let body = m.abnormalBody;
    if (success) body = funding ? partner.successBody(amount) : m.successBody(amount);
    else if (waitingForActivation && ownActivation) body = partner.activatePendingAuto;
    else if (processing) body = m.processingBody(amount);
    else if (waitingForActivation) body = partner.activatePending;

    return (
        <main style={containerStyle}>
            <div style={cardStyle}>
                <h1
                    style={{
                        margin: 0,
                        fontSize: 18,
                        color: success
                            ? 'var(--color-status-success-text)'
                            : processing || waitingForActivation
                              ? 'var(--color-navy)'
                              : 'var(--color-status-error-text)',
                    }}
                >
                    {title}
                </h1>
                <p style={{ margin: '12px 0 0', fontSize: 13, color: '#53645f' }}>{body}</p>
                {ownActivation && <ActivationWatcher accountId={activationUser.id} />}
                <Link href={back.href} style={buttonStyle}>
                    {back.label}
                </Link>
            </div>
        </main>
    );
}
