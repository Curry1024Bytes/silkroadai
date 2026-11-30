import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getCurrentUser, getOwnedPartnerOperatingBalance, getPartnerOnboarding, updateMany } = vi.hoisted(() => ({
    getCurrentUser: vi.fn(),
    getOwnedPartnerOperatingBalance: vi.fn(),
    getPartnerOnboarding: vi.fn(),
    updateMany: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser }));
vi.mock('@/lib/partner/operating-activity', () => ({ getOwnedPartnerOperatingBalance }));
vi.mock('@/lib/partner/onboarding', () => ({ getPartnerOnboarding }));
vi.mock('@/lib/db', () => ({ prisma: { tenant: { updateMany } } }));

import { GET, PATCH } from '@/app/api/portal/partner/onboarding-status/route';

const url = 'https://llmroute.club/api/portal/partner/onboarding-status';
const owner = { id: 'owner', tenant_id: 'tenant', role: 'staff', status: 'active' };
const ready = {
    domain: 'partner.example.com',
    domainReady: true,
    retailReady: true,
    priceRevision: 7,
};

function update(signupEnabled: boolean, origin = 'https://llmroute.club') {
    return PATCH(
        new NextRequest(url, {
            method: 'PATCH',
            headers: { Origin: origin, 'Content-Type': 'application/json' },
            body: JSON.stringify({ signupEnabled }),
        }),
    );
}

beforeEach(() => {
    vi.resetAllMocks();
    getCurrentUser.mockResolvedValue(owner);
    getOwnedPartnerOperatingBalance.mockResolvedValue({ active: true });
    getPartnerOnboarding.mockResolvedValue(ready);
    updateMany.mockResolvedValue({ count: 1 });
});

describe('partner onboarding status', () => {
    it('requires a session and returns a private, noncached response', async () => {
        getCurrentUser.mockResolvedValue(null);
        const response = await GET(new NextRequest(`${url}?account=owner`));
        expect(response.status).toBe(401);
        expect(response.headers.get('cache-control')).toBe('private, no-store');
        expect(getOwnedPartnerOperatingBalance).not.toHaveBeenCalled();
    });

    it('reports activation only for the original account and its active partner', async () => {
        const polling = new NextRequest(`${url}?account=owner`);
        expect(await (await GET(new NextRequest(`${url}?account=other`))).json()).toEqual({ activated: false });
        expect(getOwnedPartnerOperatingBalance).not.toHaveBeenCalled();
        getOwnedPartnerOperatingBalance.mockResolvedValueOnce(null).mockResolvedValueOnce({ active: false });
        expect(await (await GET(polling)).json()).toEqual({ activated: false });
        expect(await (await GET(polling)).json()).toEqual({ activated: false });
        expect(await (await GET(polling)).json()).toEqual({ activated: true });
    });
});

describe('partner customer registration', () => {
    it('rejects cross-origin and non-owner updates', async () => {
        expect((await update(true, 'https://other.example.com')).status).toBe(403);
        getOwnedPartnerOperatingBalance.mockResolvedValue(null);
        expect((await update(true)).status).toBe(403);
        expect(updateMany).not.toHaveBeenCalled();
    });

    it('requires both live HTTPS and a published retail price to open', async () => {
        getPartnerOnboarding
            .mockResolvedValueOnce({ ...ready, domainReady: false })
            .mockResolvedValueOnce({ ...ready, retailReady: false });
        expect((await update(true)).status).toBe(409);
        expect((await update(true)).status).toBe(409);
        expect(updateMany).not.toHaveBeenCalled();
    });

    it('checks the domain and pricing revision at the write', async () => {
        const where = {
            id: 'tenant',
            partner_owner_id: 'owner',
            status: 'active',
            primary_domain: 'partner.example.com',
            price_revision: 7,
            partner_price_sync_pending: false,
        };
        updateMany.mockResolvedValueOnce({ count: 0 });
        expect((await update(true)).status).toBe(409);
        const response = await update(true);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ signupEnabled: true });
        expect(updateMany).toHaveBeenCalledWith({ where, data: { signup_enabled: true } });
    });

    it('lets an active owner close registration when the domain or pricing is unavailable', async () => {
        expect((await update(false)).status).toBe(200);
        expect(getPartnerOnboarding).not.toHaveBeenCalled();
        expect(updateMany).toHaveBeenCalledWith({
            where: { id: 'tenant', partner_owner_id: 'owner', status: 'active' },
            data: { signup_enabled: false },
        });
    });
});
