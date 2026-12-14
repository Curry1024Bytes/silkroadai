import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { request, findUnique, resolveTenantByHost, listPartnerModelPrices, loadPartnerModelQuotes } = vi.hoisted(() => ({
    request: vi.fn(),
    findUnique: vi.fn(),
    resolveTenantByHost: vi.fn(),
    listPartnerModelPrices: vi.fn(),
    loadPartnerModelQuotes: vi.fn(),
}));
vi.mock('undici', () => ({ request }));
vi.mock('@/lib/config', () => ({ getEnv: () => ({ ADMIN_TOKEN: 'fixture-secret' }) }));
vi.mock('@/lib/db', () => ({ prisma: { tenant: { findUnique }, partnerApiDomain: { findFirst: vi.fn() } } }));
vi.mock('@/lib/enterprise/callback-network', () => ({ callbackDispatcher: {} }));
vi.mock('@/lib/partner/model-pricing', () => ({ listPartnerModelPrices, loadPartnerModelQuotes }));
vi.mock('@/lib/tenant/resolve', () => ({
    resolveTenantByHost,
    normalizeHost: (value: string | null) => value?.toLowerCase() ?? '',
}));

import { HEAD } from '@/app/api/portal/partner/site-check/route';
import { HEAD as apiHead } from '@/app/api/portal/partner/api-check/route';
import { prisma } from '@/lib/db';
import { checkPartnerDomain, getPartnerOnboarding, signPartnerSiteChallenge } from '@/lib/partner/onboarding';

const domain = 'partner.example.com';
const tenant = {
    id: 'tenant',
    partner_owner_id: 'owner',
    primary_domain: domain,
    status: 'active',
    brand_name: 'Owner 代理站',
    signup_enabled: false,
    price_revision: 1,
};

beforeEach(() => {
    vi.resetAllMocks();
    findUnique.mockResolvedValue(tenant);
    resolveTenantByHost.mockResolvedValue(tenant);
    listPartnerModelPrices.mockResolvedValue([{ cells: [{ route_ready: true, effective_wholesale_ratio: 0.5 }] }]);
    loadPartnerModelQuotes.mockResolvedValue({ prices: new Map([['model', {}]]) });
});

describe('partner site readiness', () => {
    it('matches the live HTTPS response to the requested host, tenant and challenge', async () => {
        request.mockImplementation(async (url: string) => {
            const response = await HEAD(new NextRequest(url, { method: 'HEAD', headers: { Host: domain } }));
            return {
                statusCode: response.status,
                headers: Object.fromEntries(response.headers),
                body: { dump: async () => undefined },
            };
        });

        await expect(getPartnerOnboarding(tenant.id)).resolves.toMatchObject({
            domainReady: true,
            modelsReady: true,
            retailReady: true,
            signupEnabled: false,
        });
        expect(request).toHaveBeenCalledWith(
            expect.stringMatching(
                /^https:\/\/partner\.example\.com\/api\/portal\/partner\/site-check\?challenge=[0-9a-f]{32}$/,
            ),
            expect.objectContaining({ method: 'HEAD', maxRedirections: 0 }),
        );
    });

    it('rejects an HTTPS result for a different tenant and a wholesale offer without a live route', async () => {
        request.mockImplementation(async (url: string) => ({
            statusCode: 204,
            headers: {
                'x-llmroute-partner-site': signPartnerSiteChallenge(
                    domain,
                    'other-tenant',
                    new URL(url).searchParams.get('challenge')!,
                ),
            },
            body: { dump: async () => undefined },
        }));
        listPartnerModelPrices.mockResolvedValue([{ cells: [{ route_ready: false, effective_wholesale_ratio: 0.5 }] }]);
        loadPartnerModelQuotes.mockResolvedValue({ prices: new Map() });
        await expect(getPartnerOnboarding(tenant.id)).resolves.toMatchObject({
            domainReady: false,
            modelsReady: false,
            retailReady: false,
        });
    });

    it('does not sign for aliases, inactive tenants or malformed challenges', async () => {
        const check = (host: string, challenge = 'a'.repeat(32)) =>
            HEAD(
                new NextRequest(`https://${host}/api/portal/partner/site-check?challenge=${challenge}`, {
                    method: 'HEAD',
                    headers: { Host: host },
                }),
            );
        expect((await check('alias.example.com')).status).toBe(404);
        expect((await check(domain, 'bad')).status).toBe(404);
        resolveTenantByHost.mockResolvedValue({ ...tenant, status: 'suspended' });
        expect((await check(domain)).status).toBe(404);
    });
});

it('requires the API challenge for the same host and tenant, not a website response', async () => {
    const host = 'api.example.org';
    const lookup = vi.mocked(prisma.partnerApiDomain.findFirst);
    lookup.mockResolvedValue({
        domain: host,
        tenant_id: tenant.id,
        state: 'verified',
        valid_until: new Date(Date.now() + 10000),
    });
    request.mockImplementation(async (url: string) => {
        const response = await apiHead(new NextRequest(url, { method: 'HEAD', headers: { Host: host } }));
        return {
            statusCode: response.status,
            headers: Object.fromEntries(response.headers),
            body: { dump: async () => undefined },
        };
    });
    expect(await checkPartnerDomain(host, tenant.id, true)).toBe(true);
    expect(request).toHaveBeenCalledWith(
        expect.stringMatching(/^https:\/\/api\.example\.org\/\.well-known\/partner-api\?challenge=[0-9a-f]{32}$/),
        expect.objectContaining({ method: 'HEAD', maxRedirections: 0 }),
    );
    expect(await checkPartnerDomain(host, 'other', true)).toBe(false);
    expect(await checkPartnerDomain(host, tenant.id)).toBe(false);
    lookup.mockResolvedValue(null);
    expect(await checkPartnerDomain(host, tenant.id, true)).toBe(false);
});
