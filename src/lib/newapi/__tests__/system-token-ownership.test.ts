import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { systemTokenName } from '../system-token-name';
import { resolveVerifiedSystemTokenOwner } from '../system-token-ownership';

const mocks = vi.hoisted(() => ({
    findIdentity: vi.fn(),
    findUser: vi.fn(),
    findPrimaryUser: vi.fn(),
    listCustomerTierGroups: vi.fn(),
    getTokenForCustomer: vi.fn(),
    getTokenKey: vi.fn(),
    nativeAuth: vi.fn(),
    resolveCustomerTokenBindingForGroup: vi.fn(),
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        customerPricingTokenIdentity: { findUnique: mocks.findIdentity },
        user: { findUnique: mocks.findUser, findFirst: mocks.findPrimaryUser },
    },
}));
vi.mock('@/lib/partner/tiers', () => ({ listCustomerTierGroups: mocks.listCustomerTierGroups }));
vi.mock('../client', () => ({
    getTokenForCustomer: mocks.getTokenForCustomer,
    getTokenKey: mocks.getTokenKey,
}));
vi.mock('@/lib/customer-pricing/token-binding', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/customer-pricing/token-binding')>()),
    resolveCustomerTokenBindingForGroup: mocks.resolveCustomerTokenBindingForGroup,
}));

const raw = 'a'.repeat(48);
const tenant = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const user = {
    id: 'owner',
    tenant_id: tenant,
    tenant: { status: 'active', partner_owner_id: 'owner' },
    status: 'active',
    newapi_user_id: 21,
    newapi_access_token: 'fixture-pat',
};
const token = {
    id: 2,
    user_id: 21,
    key: 'aaaa**********aaaa',
    name: systemTokenName('image', tenant),
    status: 1,
    expired_time: -1,
    unlimited_quota: true,
    group: 'image',
    auto_groups: null,
    cross_group_retry: false,
    allow_ips: null,
    model_limits_enabled: false,
};

beforeEach(() => {
    vi.resetAllMocks();
    mocks.findIdentity.mockResolvedValue({ token_id: 2, user_id: user.id, tier_key: 'image-tier' });
    mocks.findUser.mockResolvedValue(user);
    mocks.listCustomerTierGroups.mockResolvedValue([{ key: 'image-tier', newapi_group: 'image' }]);
    mocks.getTokenForCustomer.mockResolvedValue(token);
    mocks.getTokenKey.mockResolvedValue(raw);
    mocks.nativeAuth.mockImplementation(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', mocks.nativeAuth);
    mocks.resolveCustomerTokenBindingForGroup.mockResolvedValue({
        group: 'image',
        auto_groups: null,
        cross_group_retry: false,
    });
});

describe('verified hidden group system token owner', () => {
    it('supports an indexed partner system key without revealing its raw value', async () => {
        expect(await resolveVerifiedSystemTokenOwner(raw)).toEqual({
            id: user.id,
            tenant_id: tenant,
            tierKey: 'image-tier',
            publicGroup: 'image',
            nativeGroup: 'image',
            forOwner: true,
        });
        expect(mocks.findIdentity).toHaveBeenCalledWith({
            where: { key_hash: createHash('sha256').update(raw).digest('hex') },
            select: { token_id: true, user_id: true, tier_key: true },
        });
        expect(mocks.getTokenForCustomer).toHaveBeenCalledWith({ userId: 21, accessToken: 'fixture-pat' }, 2);
    });

    it('also verifies an ordinary platform group token', async () => {
        mocks.findUser.mockResolvedValueOnce({ ...user, tenant_id: PLATFORM_TENANT_ID });
        mocks.getTokenForCustomer.mockResolvedValueOnce({ ...token, name: 'portal-internal-image' });
        expect(await resolveVerifiedSystemTokenOwner(raw)).toEqual({
            id: user.id,
            tenant_id: PLATFORM_TENANT_ID,
            tierKey: 'image-tier',
            publicGroup: 'image',
            nativeGroup: 'image',
            forOwner: false,
        });
    });

    it('verifies a legacy primary key only for the platform catalog fallback', async () => {
        mocks.findIdentity.mockResolvedValue(null);
        mocks.findPrimaryUser.mockResolvedValue({
            ...user,
            tenant_id: PLATFORM_TENANT_ID,
            newapi_system_token_id: '2',
        });
        mocks.listCustomerTierGroups.mockResolvedValue([{ key: 'default-tier', newapi_group: 'default' }]);
        mocks.resolveCustomerTokenBindingForGroup.mockResolvedValue({
            group: 'default',
            auto_groups: null,
            cross_group_retry: false,
        });
        mocks.getTokenForCustomer.mockResolvedValue({ ...token, group: 'default', name: 'portal-internal' });
        expect(await resolveVerifiedSystemTokenOwner(raw)).toBeNull();
        expect(await resolveVerifiedSystemTokenOwner(raw, true)).toMatchObject({
            id: user.id,
            tenant_id: PLATFORM_TENANT_ID,
            tierKey: 'default-tier',
            nativeGroup: 'default',
        });
        expect(mocks.findPrimaryUser).toHaveBeenCalledTimes(1);
        mocks.findPrimaryUser.mockResolvedValueOnce({ ...user, newapi_system_token_id: '2' });
        expect(await resolveVerifiedSystemTokenOwner(raw, true)).toBeNull();
    });

    it('rejects a tenant transfer even if the group still exists in the destination', async () => {
        mocks.findUser.mockResolvedValueOnce({ ...user, tenant_id: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee' });
        expect(await resolveVerifiedSystemTokenOwner(raw)).toBeNull();
        expect(mocks.nativeAuth).not.toHaveBeenCalled();
    });

    it.each([
        { status: 2 },
        { user_id: 22 },
        { id: 3 },
        { expired_time: 1 },
        { allow_ips: '127.0.0.1' },
        { model_limits_enabled: true },
        { group: 'other' },
    ])('rejects a native credential that no longer meets system-key restrictions: %o', async (change) => {
        mocks.getTokenForCustomer.mockResolvedValueOnce({ ...token, ...change });
        expect(await resolveVerifiedSystemTokenOwner(raw)).toBeNull();
        expect(mocks.getTokenKey).not.toHaveBeenCalled();
    });

    it('rejects a stale ownership index after key rotation, including a rotation that leaves the mask unchanged', async () => {
        mocks.nativeAuth.mockResolvedValueOnce(new Response(null, { status: 401 }));
        expect(await resolveVerifiedSystemTokenOwner(raw)).toBeNull();
        expect(mocks.getTokenKey).not.toHaveBeenCalled();
    });

    it('reuses native authentication only for the current already-authorized catalog request', async () => {
        expect(await resolveVerifiedSystemTokenOwner(raw, true, true)).not.toBeNull();
        expect(mocks.nativeAuth).not.toHaveBeenCalled();
        expect(await resolveVerifiedSystemTokenOwner(raw, true, false)).not.toBeNull();
        expect(mocks.nativeAuth).toHaveBeenCalledTimes(1);
        expect(mocks.getTokenKey).not.toHaveBeenCalled();
    });
});
