/**
 * P6a: OAuth branch-4 (brand-new email → create user) must attribute the new
 * customer to the request-domain's tenant (tenantId passed by the callback).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockOAuthFindUnique = vi.fn();
const mockUserFindUnique = vi.fn();
const mockUserCreate = vi.fn();
const mockUserDelete = vi.fn();
const mockTokenCreate = vi.fn();
const mockProvisioningJobUpsert = vi.fn();
const mockTransaction = vi.fn();
const mockProvision = vi.fn();
const mockGetOrCreateSystemToken = vi.fn();
const mockListEnabledChannelGroups = vi.fn();
const mockPartnerQuotes = vi.fn();
const mockTenantFindUnique = vi.fn();

function partnerQuotes(openTiers: string[]) {
    return {
        prices: new Map(),
        ratios: new Map(),
        configured: new Set(),
        openTiers: new Set(openTiers),
    };
}

vi.mock('@/lib/db', () => ({
    prisma: {
        tenant: { findUnique: (...args: unknown[]) => mockTenantFindUnique(...args) },
        pricingPublishCoordinator: { upsert: async () => ({ active_job_id: null }) },
        channelGroupRetirementJob: { findFirst: async () => null },
        channelGroup: { findFirst: async () => ({ id: 'available-tier' }) },
        oAuthAccount: { findUnique: (...a: unknown[]) => mockOAuthFindUnique(...a) },
        user: {
            findUnique: (...a: unknown[]) => mockUserFindUnique(...a),
            create: (...a: unknown[]) => mockUserCreate(...a),
            update: vi.fn(),
            delete: (...a: unknown[]) => mockUserDelete(...a),
        },
        newApiToken: { create: (...a: unknown[]) => mockTokenCreate(...a) },
        customerProvisioningJob: { upsert: (...a: unknown[]) => mockProvisioningJobUpsert(...a) },
        $transaction: (...a: unknown[]) => mockTransaction(...a),
    },
}));
vi.mock('@/lib/newapi/client', () => ({
    provisionNewCustomer: (...a: unknown[]) => mockProvision(...a),
    deleteUser: vi.fn(),
    searchUser: vi.fn(),
}));
const mockGetDefaultChannelGroup = vi.fn();
vi.mock('@/lib/channel-group', () => ({
    getDefaultChannelGroup: (...a: unknown[]) => mockGetDefaultChannelGroup(...a),
    listEnabledChannelGroups: (...a: unknown[]) => mockListEnabledChannelGroups(...a),
}));
vi.mock('@/lib/partner/model-pricing', () => ({
    loadPartnerModelQuotes: (...a: unknown[]) => mockPartnerQuotes(...a),
}));
vi.mock('@/lib/newapi/system-token', () => ({
    getOrCreateSystemToken: (...a: unknown[]) => mockGetOrCreateSystemToken(...a),
}));

import { createOAuthUserWithPassword, linkOrCreateOAuthUser } from '@/lib/auth/oauth/account-link';

const IDENTITY = { provider: 'github', providerAccountId: 'gh-1', email: 'new@example.com', nameHint: 'New' };

beforeEach(() => {
    vi.clearAllMocks();
    process.env.PORTAL_CUSTOMER_PROVISIONING_ENC_KEY = '11'.repeat(32);
    mockTenantFindUnique.mockResolvedValue({ partner_owner_id: null, partner_default_tier_key: null });
    mockOAuthFindUnique.mockResolvedValue(null); // no existing link
    mockUserFindUnique.mockResolvedValue(null); // brand new email → branch 4
    mockUserCreate.mockResolvedValue({ id: 'u1', session_token_version: 1 });
    mockProvisioningJobUpsert.mockResolvedValue({ id: 'job-1', status: 'queued' });
    mockProvision.mockResolvedValue({
        newapi_user_id: 42,
        newapi_username: 'c-u1',
        newapi_access_token: 'acc',
        newapi_token_id: 7,
        newapi_token_value: 'sk-xxx',
    });
    mockTransaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) =>
        work((await import('@/lib/db')).prisma),
    );
    mockGetOrCreateSystemToken.mockResolvedValue(undefined);
    const group = {
        key: 'gpt特惠分组',
        newapi_group: 'GPT-特惠反代',
        is_default: true,
        enabled: true,
    };
    mockGetDefaultChannelGroup.mockResolvedValue(group);
    mockListEnabledChannelGroups.mockResolvedValue([group]);
    mockPartnerQuotes.mockResolvedValue(partnerQuotes([group.key]));
});

describe('linkOrCreateOAuthUser — tenant attribution (branch 4)', () => {
    it('stamps tenant_id from the passed tenantId on the new user', async () => {
        const out = await createOAuthUserWithPassword(IDENTITY, 'test-hash', 'tenant-7');
        expect(out).toEqual({ ok: true, userId: 'u1', tokenVersion: 1 });
        expect(mockUserCreate.mock.calls[0][0].data.tenant_id).toBe('tenant-7');
        expect(mockPartnerQuotes).toHaveBeenCalledWith('tenant-7', { forOwner: false });
        expect(mockProvisioningJobUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({
                    user_id: 'u1',
                    email: IDENTITY.email,
                    newapi_group: 'GPT-特惠反代',
                }),
            }),
        );
    });

    it('queues the partner-selected group rather than the platform default on signup', async () => {
        mockTenantFindUnique.mockResolvedValue({ partner_owner_id: null, partner_default_tier_key: 'economy' });
        mockListEnabledChannelGroups.mockResolvedValue([
            { key: 'premium', newapi_group: 'premium-group', is_default: true },
            { key: 'economy', newapi_group: 'economy-group', is_default: false },
        ]);
        mockPartnerQuotes.mockResolvedValue(partnerQuotes(['premium', 'economy']));
        const result = await createOAuthUserWithPassword(IDENTITY, 'test-hash', 'tenant-7');
        expect(result.ok).toBe(true);
        expect(mockProvisioningJobUpsert.mock.calls[0][0].create).toMatchObject({
            tier_key: 'economy',
            newapi_group: 'economy-group',
        });
    });

    it('partner tenant with no published retail prices refuses signup', async () => {
        mockPartnerQuotes.mockResolvedValue(partnerQuotes([]));
        const out = await createOAuthUserWithPassword(IDENTITY, 'test-hash', 'tenant-7');
        expect(out).toEqual({ ok: false, error: 'provisioning_failed' });
        expect(mockPartnerQuotes).toHaveBeenCalledWith('tenant-7', { forOwner: false });
        expect(mockUserCreate).not.toHaveBeenCalled();
    });

    it('no tenantId → tenant_id null (back-compat)', async () => {
        await createOAuthUserWithPassword(IDENTITY, 'test-hash');
        expect(mockUserCreate.mock.calls[0][0].data.tenant_id).toBeNull();
    });

    it('existing link (branch 1) → does NOT create a user (no re-attribution)', async () => {
        mockOAuthFindUnique.mockResolvedValue({ user: { id: 'existing', status: 'active', tenant_id: 'tenant-7' } });
        const out = await linkOrCreateOAuthUser(IDENTITY, 'tenant-7');
        expect(out).toEqual({ ok: true, userId: 'existing', branch: 1 });
        expect(mockUserCreate).not.toHaveBeenCalled();
    });
});
