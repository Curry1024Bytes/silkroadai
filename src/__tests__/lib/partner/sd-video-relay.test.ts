import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    identify: vi.fn(),
    user: vi.fn(),
    task: vi.fn(),
    token: vi.fn(),
    nativeUser: vi.fn(),
    tier: vi.fn(),
    quote: vi.fn(),
    route: vi.fn(),
    relayToken: vi.fn(),
    reserve: vi.fn(),
    record: vi.fn(),
    reconcile: vi.fn(),
    fetch: vi.fn(),
}));

vi.mock('@/lib/customer-pricing/identity', () => ({ resolveCustomerPricingTokenIdentity: mocks.identify }));
vi.mock('@/lib/customer-pricing/request-guard', () => ({
    hasCustomerPricingOriginTask: () => false,
    fetchWithCustomerPricingAdmission: (_req: unknown, url: string, init: RequestInit) => fetch(url, init),
}));
vi.mock('@/lib/db', () => ({
    prisma: { user: { findUnique: mocks.user }, partnerRequest: { findFirst: mocks.task } },
}));
vi.mock('@/lib/newapi/client', () => ({
    getTokenForCustomer: mocks.token,
    getUser: mocks.nativeUser,
    getOption: async () => 'true',
    NewApiTokenSchema: { parse: (value: unknown) => value },
}));
vi.mock('@/lib/models/machine-catalog', () => ({ loadPartnerMachineCatalog: vi.fn() }));
vi.mock('@/lib/partner/tiers', () => ({ listCustomerTierGroups: mocks.tier }));
vi.mock('@/lib/partner/model-pricing', () => ({ resolvePartnerModelPrice: mocks.quote }));
vi.mock('@/lib/partner/native-route', () => ({ ensurePartnerNativeRoute: mocks.route }));
vi.mock('@/lib/partner/relay-token', () => ({ getPartnerRelayToken: mocks.relayToken }));
vi.mock('@/lib/partner/operating-ledger', () => ({
    reservePartnerRequest: mocks.reserve,
    recordPartnerUpstreamResponse: mocks.record,
}));
vi.mock('@/lib/partner/reconcile', () => ({ reconcilePartnerRequest: mocks.reconcile }));
vi.mock('@/lib/partner/owner-identity', () => ({ resolvePartnerOwnerRelayIdentity: vi.fn() }));

import { partnerUserGroup } from '@/lib/partner/group';
import { partnerRelayFetch } from '@/lib/partner/relay';

const tenantId = '11111111-2222-3333-4444-555555555555';
const sourceGroup = 'SD特惠';
const tierKey = 'sd-cheap';
const model = 'sd-2.5-1080P-novideo';
const billingGroup = 'pp-sd25-1080p-none';
const submit = '/v1/videos';
const base = process.env.NEWAPI_BASE_URL || 'http://localhost:3000';
const requestBody = { model, resolution: '1080p', prompt: 'scene', duration: 4 };

function submitVideo(body: Record<string, unknown>, path = submit) {
    const url = new URL(path, base).href;
    const headers = new Headers({ authorization: 'Bearer sk-customer', 'content-type': 'application/json' });
    const request = new NextRequest(url, { headers, method: 'POST' });
    return partnerRelayFetch(request, url, { headers, method: 'POST', body: JSON.stringify(body) });
}

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('PORTAL_SD_EXPANDED_MODELS_ENABLED', 'false');
    vi.stubEnv('PORTAL_SD_25_1080P_NOVIDEO_ENABLED', 'true');
    vi.stubGlobal('fetch', mocks.fetch);
    mocks.identify.mockResolvedValue({ tokenId: 2, userId: 'customer', tierKey });
    mocks.user.mockResolvedValue({
        id: 'customer',
        status: 'active',
        email: 'customer@example.test',
        tenant_id: tenantId,
        newapi_user_id: 7,
        newapi_access_token: 'customer-access-token',
        tenant: {
            id: tenantId,
            status: 'active',
            partner_owner_id: 'owner',
            prepaid_balance_cny: { lte: () => false },
            partner_reserved_cny: 0,
            price_revision: 17,
            partner_price_sync_pending: false,
        },
    });
    mocks.token.mockResolvedValue({
        id: 2,
        user_id: 7,
        status: 1,
        group: sourceGroup,
        expired_time: -1,
        unlimited_quota: true,
    });
    mocks.nativeUser.mockResolvedValue({ id: 7, status: 1, role: 1, group: partnerUserGroup(tenantId), quota: 1000 });
    mocks.tier.mockResolvedValue([{ key: tierKey, newapi_group: sourceGroup }]);
    mocks.quote.mockResolvedValue({ model, basis: 'fixed_video_second', nativeBaseRateCny: 1, wholesaleRatio: 1.2 });
    mocks.route.mockResolvedValue({ billingGroup });
    mocks.relayToken.mockResolvedValue({ key: 'sk-native', tokenId: 9, name: 'native' });
    mocks.reserve.mockResolvedValue('reserved');
    mocks.reconcile.mockResolvedValue(undefined);
    mocks.fetch.mockImplementation(async () => Response.json({ id: 'task_test', model }));
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe('partner SD特惠 video relay', () => {
    it('reserves the wholesale amount before submitting exactly once with the private SKU Key', async () => {
        expect((await submitVideo(requestBody)).ok).toBe(true);
        expect(mocks.reserve).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                billingGroup,
                originalNewapiTokenId: 2,
                newapiTokenId: 9,
                estimateCny: expect.closeTo(4.8, 8),
                priceRevision: 17,
            }),
        );
        expect(mocks.reserve.mock.invocationCallOrder[0]).toBeLessThan(mocks.fetch.mock.invocationCallOrder[0]);
        expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(
            new URL(submit, base).href,
            expect.objectContaining({ body: JSON.stringify(requestBody), redirect: 'error' }),
        );
        expect(mocks.fetch.mock.calls[0][1].headers.get('authorization')).toBe('Bearer sk-native');
        expect(mocks.record).toHaveBeenCalledExactlyOnceWith('reserved', expect.any(Response), true);
    });

    it('rejects an invalid SKU/spec, a non-video endpoint, and a blocked Key before reserving or submitting', async () => {
        await expect(
            submitVideo({
                ...requestBody,
                references: [{ type: 'video', role: 'reference', url: 'https://example.com/clip.mp4' }],
            }),
        ).rejects.toMatchObject({ status: 400 });
        await expect(submitVideo(requestBody, '/v1/chat/completions')).rejects.toMatchObject({ status: 400 });
        mocks.token.mockResolvedValue({
            id: 2,
            user_id: 7,
            status: 1,
            group: sourceGroup,
            expired_time: -1,
            unlimited_quota: true,
            model_limits_enabled: true,
            model_limits: 'sd-2.5-1080P',
        });
        await expect(submitVideo(requestBody)).rejects.toMatchObject({ status: 403 });
        expect(mocks.reserve).not.toHaveBeenCalled();
        expect(mocks.fetch).not.toHaveBeenCalled();
    });
});
