import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { NextRequest } from 'next/server';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { STUDIO_COOKIE } from '@/lib/toonflow/access';
import { GET } from '../route';

const mocks = vi.hoisted(() => ({
    readPartnerLogo: vi.fn(),
    authenticateStudioSession: vi.fn(),
    getCustomerBalance: vi.fn(),
    getOwnedPartnerOperatingBalance: vi.fn(),
    getPartnerOperatingSpend: vi.fn(),
}));

vi.mock('@/lib/partner/logo-storage', () => ({ readPartnerLogo: mocks.readPartnerLogo }));
vi.mock('@/lib/toonflow/grants', () => ({
    authenticateStudioSession: mocks.authenticateStudioSession,
}));
vi.mock('@/lib/billing/customer-balance', () => ({
    getCustomerBalance: mocks.getCustomerBalance,
}));
vi.mock('@/lib/partner/operating-activity', () => ({
    getOwnedPartnerOperatingBalance: mocks.getOwnedPartnerOperatingBalance,
    getPartnerOperatingSpend: mocks.getPartnerOperatingSpend,
}));

const accountId = '0a8cc131-181e-43a0-835c-1f725a4f248a';
const otherAccountId = '5cd7de91-85a5-4f18-a4cd-7ef85461316c';
const workspace = 'studio-u0a8cc131181e43a0835c1f725a4f248a.portal.test';
const session = 's'.repeat(43);
const secret = 'a4'.repeat(32);
const user = {
    id: accountId,
    email: 'studio@example.com',
    nickname: 'Studio',
    status: 'active',
    role: 'customer',
    tenant_id: PLATFORM_TENANT_ID,
};
const tenant = { id: PLATFORM_TENANT_ID, brand_name: 'LLmRoute', partner_owner_id: null };

function request(overrides: Record<string, string> = {}) {
    return new NextRequest('https://' + workspace + '/api/internal/toonflow/account', {
        headers: {
            host: workspace,
            'x-toonflow-host': workspace,
            'x-forwarded-proto': 'https',
            'x-toonflow-gateway-secret': secret,
            cookie: STUDIO_COOKIE + '=' + session,
            ...overrides,
        },
    });
}

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('PORTAL_FLAVOR', '');
    vi.stubEnv('PORTAL_HOST_ONLY_COOKIES', 'true');
    vi.stubEnv('BRAND_COOKIE_DOMAIN', '.portal.test');
    vi.stubEnv('TOONFLOW_ENABLED', 'true');
    vi.stubEnv('TOONFLOW_PORTAL_ORIGIN', 'https://portal.test');
    vi.stubEnv('TOONFLOW_BASE_DOMAIN', 'studio.portal.test');
    vi.stubEnv('TOONFLOW_ACCOUNTS', accountId);
    vi.stubEnv('TOONFLOW_GATEWAY_SECRET', secret);
    mocks.authenticateStudioSession.mockResolvedValue({ user, tenant, portalOrigin: 'https://portal.test' });
    mocks.getCustomerBalance.mockResolvedValue({
        balanceCny: 123.4567,
        spentCny: 32.1,
        source: 'newapi',
        stale: false,
        quota: { remain: 500, used: 100 },
    });
});

afterEach(() => vi.unstubAllEnvs());

describe('GET /api/internal/toonflow/account', () => {
    it('requires a trusted gateway before accessing the account', async () => {
        const response = await GET(request({ 'x-toonflow-gateway-secret': 'invalid' }));
        expect(response.status).toBe(403);
        expect(response.headers.get('cache-control')).toBe('no-store, must-revalidate');
        expect(mocks.authenticateStudioSession).not.toHaveBeenCalled();
        expect(mocks.getCustomerBalance).not.toHaveBeenCalled();
    });

    it('rejects requests for an unmapped host', async () => {
        const host = 'studio-u' + otherAccountId.replaceAll('-', '') + '.portal.test';
        const response = await GET(request({ host, 'x-toonflow-host': host }));
        expect(response.status).toBe(403);
        expect(mocks.authenticateStudioSession).not.toHaveBeenCalled();
    });

    it('requires the Studio session', async () => {
        expect((await GET(request({ cookie: 'unrelated=other' }))).status).toBe(401);
        expect(mocks.authenticateStudioSession).not.toHaveBeenCalled();
        mocks.authenticateStudioSession.mockResolvedValueOnce(null);
        expect((await GET(request())).status).toBe(401);
        expect(mocks.authenticateStudioSession).toHaveBeenCalledWith(accountId, session);
        expect(mocks.getCustomerBalance).not.toHaveBeenCalled();
    });

    it('returns only the mapped customer identity and actual balance', async () => {
        const response = await GET(request());
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store, must-revalidate');
        expect(mocks.authenticateStudioSession).toHaveBeenCalledWith(accountId, session);
        expect(mocks.getCustomerBalance).toHaveBeenCalledWith(accountId);
        expect(await response.json()).toEqual({
            user: { email: user.email, nickname: user.nickname },
            brandName: 'LLmRoute',
            brandLogo: expect.stringMatching(/^data:image\/x-icon;base64,/),
            brandColor: null,
            balanceCny: 123.4567,
            spentCny: 32.1,
            stale: false,
            currency: 'CNY',
            links: {
                account: 'https://portal.test/dashboard',
                recharge: 'https://portal.test/pay',
                usage: 'https://portal.test/logs',
                studio: 'https://portal.test/studio',
            },
        });
    });

    it('shows customers the logo uploaded by their own partner', async () => {
        const file = 'e0c81c7d-0189-4998-a984-fa6cd530602f.webp';
        mocks.readPartnerLogo.mockResolvedValueOnce(
            await sharp({ create: { width: 300, height: 160, channels: 3, background: '#1177aa' } })
                .webp()
                .toBuffer(),
        );
        mocks.authenticateStudioSession.mockResolvedValueOnce({
            user: { ...user, tenant_id: otherAccountId },
            tenant: {
                id: otherAccountId,
                brand_name: '影像',
                primary_color: '#1177aa',
                logo_url: `https://portal.test/assets/partner-logos/${otherAccountId}/${file}`,
            },
            portalOrigin: 'https://partner.example.com',
        });
        expect(await (await GET(request())).json()).toMatchObject({
            brandName: '影像',
            brandColor: '#1177aa',
            brandLogo: expect.stringMatching(/^data:image\/webp;base64,/),
        });
        expect(mocks.readPartnerLogo).toHaveBeenCalledWith(otherAccountId, file);
    });

    it.each([
        ['https://cdn.example.com/brand.png', 'https://cdn.example.com/brand.png'],
        ['https://portal.test/assets/partner-logos/other/logo.webp', null],
        ['http://cdn.example.com/brand.png', null],
    ])('limits custom logo references to the current brand (%s)', async (logo, expected) => {
        mocks.authenticateStudioSession.mockResolvedValueOnce({
            user: { ...user, tenant_id: otherAccountId },
            tenant: { id: otherAccountId, brand_name: 'Partner', logo_url: logo },
            portalOrigin: 'https://partner.example.com',
        });
        expect(await (await GET(request())).json()).toMatchObject({ brandLogo: expected });
        expect(mocks.readPartnerLogo).not.toHaveBeenCalled();
    });

    it('uses owner operating balance and the bound brand for partner owners', async () => {
        mocks.authenticateStudioSession.mockResolvedValueOnce({
            user: { ...user, role: 'staff', tenant_id: otherAccountId },
            tenant: { id: otherAccountId, brand_name: 'Partner', partner_owner_id: accountId },
            portalOrigin: 'https://partner.example.com',
        });
        mocks.getOwnedPartnerOperatingBalance.mockResolvedValueOnce({ active: true, availableCny: '20.5' });
        mocks.getPartnerOperatingSpend.mockResolvedValueOnce(4.2);
        const response = await GET(request());
        expect(await response.json()).toMatchObject({
            brandName: 'Partner',
            brandLogo: null,
            balanceCny: 20.5,
            spentCny: 4.2,
            stale: false,
            links: {
                account: 'https://partner.example.com/partner/dashboard',
                recharge: 'https://partner.example.com/partner/wallet',
                usage: 'https://partner.example.com/partner/earnings',
                studio: 'https://partner.example.com/studio',
            },
        });
        expect(mocks.getCustomerBalance).not.toHaveBeenCalled();
        expect(mocks.getPartnerOperatingSpend).toHaveBeenCalledWith(otherAccountId);
    });

    it('preserves the authoritative stale-cache status', async () => {
        mocks.getCustomerBalance.mockResolvedValueOnce({ balanceCny: 8, spentCny: 7, stale: true });
        const response = await GET(request());
        expect(await response.json()).toMatchObject({ balanceCny: 8, spentCny: 7, stale: true });
    });

    it('keeps the account panel available with no remaining model balance', async () => {
        mocks.getCustomerBalance.mockResolvedValueOnce({ balanceCny: 0, spentCny: 7, stale: false });
        const response = await GET(request());
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            user: { email: user.email },
            balanceCny: 0,
            spentCny: 7,
            stale: false,
        });
        expect(mocks.getCustomerBalance).toHaveBeenCalledTimes(1);
        expect(mocks.getOwnedPartnerOperatingBalance).not.toHaveBeenCalled();
    });

    it('returns identity and unknown balance when the billing service is unavailable', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            mocks.getCustomerBalance.mockRejectedValueOnce(new Error('mock upstream unavailable'));
            const response = await GET(request());
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({
                user: { email: user.email, nickname: user.nickname },
                balanceCny: null,
                spentCny: null,
                stale: true,
            });
        } finally {
            warn.mockRestore();
        }
    });
});
