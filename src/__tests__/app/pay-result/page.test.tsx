/**
 * W5 D2 — /pay/result page server-component render smoke.
 *
 * Mirror of W4-2 portal-balance test pattern. Mocks prisma at the boundary,
 * exercises 4 states:
 *   - missing order_id query → "访问无效"
 *   - order not found → "订单异常" + 客服 hint
 *   - order COMPLETED → "付款成功" + amount + /balance back link
 *   - order PAID/RECHARGING → "付款已收到,处理中" + /balance back link
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { Prisma } from '@prisma/client';

const mockOrderFindUnique = vi.fn();
const { getCurrentUser, getOwnedPartnerOperatingBalance, redirect } = vi.hoisted(() => ({
    getCurrentUser: vi.fn(),
    getOwnedPartnerOperatingBalance: vi.fn(),
    redirect: vi.fn((path: string) => {
        throw new Error(`Redirected to ${path}`);
    }),
}));

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({ redirect }));
vi.mock('@/lib/i18n/server', () => ({ getLocale: async () => 'zh' }));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser }));
vi.mock('@/lib/partner/operating-activity', () => ({ getOwnedPartnerOperatingBalance }));
vi.mock('@/lib/order/status-access', () => ({
    ORDER_STATUS_ACCESS_QUERY_KEY: 'access_token',
    verifyOrderStatusAccessToken: (orderId: string, token: string | null) => token === `valid-${orderId}`,
}));
vi.mock('@/app/become-partner/activation-watcher', () => ({
    ActivationWatcher: ({ accountId }: { accountId: string }) => <span data-activation-watcher={accountId} />,
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        order: {
            findUnique: (...args: unknown[]) => mockOrderFindUnique(...args),
        },
    },
}));

import PayResultPage from '@/app/pay/result/page';
import PayQrPage from '@/app/pay/qr/page';

const ORDER_ID = 'order-w5d2-test-1';
const activationOrder = {
    id: ORDER_ID,
    status: 'COMPLETED',
    amount: new Prisma.Decimal('2000.00'),
    orderType: 'partner_activation',
    tenant_id: 'activation-tenant',
    user_id: 'applicant',
};
const applicant = { id: 'applicant', status: 'active' };

beforeEach(() => {
    vi.clearAllMocks();
    getCurrentUser.mockResolvedValue(null);
    getOwnedPartnerOperatingBalance.mockResolvedValue(null);
});

describe('<PayResultPage /> SSR smoke (W5 D2)', () => {
    it('"访问无效" when order_id and out_trade_no are both missing', async () => {
        const html = renderToString(await PayResultPage({ searchParams: Promise.resolve({}) }));
        expect(html).toContain('访问无效');
        expect(html).toContain('缺少订单参数');
        // Falls back to /
        expect(html).toMatch(/href="\/"[^>]*>返回首页/);
        expect(mockOrderFindUnique).not.toHaveBeenCalled();
    });

    it('"订单异常" + 微信 LLmRoute when order not found in DB', async () => {
        mockOrderFindUnique.mockResolvedValue(null);

        const html = renderToString(
            await PayResultPage({ searchParams: Promise.resolve({ order_id: 'nonexistent' }) }),
        );
        expect(html).toContain('订单异常');
        expect(html).toContain('LLmRoute');
        expect(mockOrderFindUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'nonexistent' } }));
    });

    it('"付款成功" + amount + /balance link when order COMPLETED', async () => {
        mockOrderFindUnique.mockResolvedValue({
            id: ORDER_ID,
            status: 'COMPLETED',
            amount: new Prisma.Decimal('10.00'),
        });

        const html = renderToString(await PayResultPage({ searchParams: Promise.resolve({ order_id: ORDER_ID }) }));
        expect(html).toContain('付款成功');
        expect(html).toMatch(/\$(<!-- -->)?10\.00/);
        expect(html).toContain('60 秒');
        expect(html).toMatch(/href="\/balance"/);
    });

    it('"付款已收到,处理中" when order is PAID (webhook still in flight)', async () => {
        mockOrderFindUnique.mockResolvedValue({
            id: ORDER_ID,
            status: 'PAID',
            amount: new Prisma.Decimal('10.00'),
        });

        const html = renderToString(await PayResultPage({ searchParams: Promise.resolve({ order_id: ORDER_ID }) }));
        expect(html).toContain('付款已收到');
        expect(html).toContain('处理中');
        expect(html).toMatch(/href="\/balance"/);
    });

    it('"付款已收到,处理中" when order is RECHARGING (CAS lock taken)', async () => {
        mockOrderFindUnique.mockResolvedValue({
            id: ORDER_ID,
            status: 'RECHARGING',
            amount: new Prisma.Decimal('10.00'),
        });

        const html = renderToString(await PayResultPage({ searchParams: Promise.resolve({ order_id: ORDER_ID }) }));
        expect(html).toContain('处理中');
    });

    it('"订单异常" when status is FAILED / EXPIRED / CANCELLED', async () => {
        for (const status of ['FAILED', 'EXPIRED', 'CANCELLED']) {
            mockOrderFindUnique.mockResolvedValue({
                id: ORDER_ID,
                status,
                amount: new Prisma.Decimal('10.00'),
            });

            const html = renderToString(await PayResultPage({ searchParams: Promise.resolve({ order_id: ORDER_ID }) }));
            expect(html).toContain('订单异常');
            expect(html).toContain('LLmRoute');
        }
    });

    it('accepts legacy `out_trade_no` query as a fallback', async () => {
        // Some gateway redirect-back flows pass `out_trade_no` instead of
        // the W4-1 D2 canonical `order_id`. The page should treat them
        // equivalently.
        mockOrderFindUnique.mockResolvedValue({
            id: ORDER_ID,
            status: 'COMPLETED',
            amount: new Prisma.Decimal('5.00'),
        });

        const html = renderToString(await PayResultPage({ searchParams: Promise.resolve({ out_trade_no: ORDER_ID }) }));
        expect(html).toContain('付款成功');
        expect(mockOrderFindUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: ORDER_ID } }));
    });

    it('prefers order_id over out_trade_no when both are present', async () => {
        mockOrderFindUnique.mockResolvedValue({
            id: 'real',
            status: 'COMPLETED',
            amount: new Prisma.Decimal('1.00'),
        });

        await PayResultPage({
            searchParams: Promise.resolve({ order_id: 'real', out_trade_no: 'legacy' }),
        });

        expect(mockOrderFindUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'real' } }));
    });
});

describe('partner activation payment handoff', () => {
    const resultParams = { order_id: ORDER_ID, access_token: `valid-${ORDER_ID}` };

    it.each(['COMPLETED', 'CANCELLED'])('redirects the activated owner from a %s order', async (status) => {
        mockOrderFindUnique.mockResolvedValue({ ...activationOrder, status });
        getCurrentUser.mockResolvedValue(applicant);
        getOwnedPartnerOperatingBalance.mockResolvedValue({ active: true });

        await expect(PayResultPage({ searchParams: Promise.resolve(resultParams) })).rejects.toThrow(
            'Redirected to /partner/onboarding',
        );
        expect(getOwnedPartnerOperatingBalance).toHaveBeenCalledWith(applicant);
    });

    it('lets a signed-out payer sign in to continue when payment has been completed', async () => {
        mockOrderFindUnique.mockResolvedValue(activationOrder);

        const html = renderToString(await PayResultPage({ searchParams: Promise.resolve(resultParams) }));

        expect(html).toContain('付款成功');
        expect(html).toContain('href="/become-partner"');
        expect(html).toContain('登录后继续配置');
        expect(html).not.toContain('data-activation-watcher');
    });

    it('waits for confirmation only in the signed-in applicant account', async () => {
        mockOrderFindUnique.mockResolvedValue({ ...activationOrder, status: 'PENDING' });
        getCurrentUser.mockResolvedValueOnce(applicant).mockResolvedValueOnce({ ...applicant, id: 'other-user' });

        const ownResult = renderToString(await PayResultPage({ searchParams: Promise.resolve(resultParams) }));
        const otherResult = renderToString(await PayResultPage({ searchParams: Promise.resolve(resultParams) }));

        expect(ownResult).toContain('等待支付确认');
        expect(ownResult).toContain('data-activation-watcher="applicant"');
        expect(otherResult).not.toContain('data-activation-watcher');
        expect(redirect).not.toHaveBeenCalled();
        expect(getOwnedPartnerOperatingBalance).toHaveBeenCalledTimes(1);
    });

    it('checks the order access token before inspecting the signed-in account', async () => {
        mockOrderFindUnique.mockResolvedValue(activationOrder);
        getCurrentUser.mockResolvedValue(applicant);

        const html = renderToString(
            await PayResultPage({ searchParams: Promise.resolve({ order_id: ORDER_ID, access_token: 'invalid' }) }),
        );

        expect(html).toContain('未找到该订单');
        expect(getCurrentUser).not.toHaveBeenCalled();
    });

    it('checks activation while the applicant waits on the checkout QR page', async () => {
        mockOrderFindUnique.mockResolvedValue({
            ...activationOrder,
            status: 'PENDING',
            qrCode: 'https://example.com/payment.png',
            paymentType: 'alipay',
        });
        getCurrentUser.mockResolvedValue(applicant);

        const html = renderToString(
            await PayQrPage({ searchParams: Promise.resolve({ orderId: ORDER_ID, t: resultParams.access_token }) }),
        );

        expect(html).toContain('使用支付宝扫码支付');
        expect(html).toContain('data-activation-watcher="applicant"');
    });
});
