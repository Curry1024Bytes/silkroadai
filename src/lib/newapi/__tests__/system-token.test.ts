/**
 * PR-T1 Phase 0b — getOrCreateSystemToken unit tests.
 *
 * Exercises:
 *   - fast path: row already has value → no new-api calls
 *   - first-time provision: 3-step new-api flow + DB persist
 *   - race: concurrent callers → only one persists, the loser cleans
 *     its orphan
 *   - failure modes: user_not_found / user_not_provisioned /
 *     newapi_create_failed / newapi_lookup_failed
 *
 * No real network; prisma + new-api client are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { systemTokenName } from '@/lib/newapi/system-token-name';

const mockUserFindUnique = vi.fn();
const mockUserUpdateMany = vi.fn();
const mockPricingBindings = vi.fn();
const mockIdentityFindUnique = vi.fn();
const mockIdentityUpsert = vi.fn();
const mockListCustomerTierGroups = vi.fn();
vi.mock('@/lib/partner/tiers', () => ({
    listCustomerTierGroups: (...args: unknown[]) => mockListCustomerTierGroups(...args),
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        user: {
            findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
            updateMany: (...args: unknown[]) => mockUserUpdateMany(...args),
        },
        customerPricingBinding: { findMany: (...args: unknown[]) => mockPricingBindings(...args) },
        customerPricingTokenIdentity: {
            findUnique: (...args: unknown[]) => mockIdentityFindUnique(...args),
            upsert: (...args: unknown[]) => mockIdentityUpsert(...args),
        },
    },
}));

const mockCreateToken = vi.fn();
const mockListTokens = vi.fn();
const mockGetTokenKey = vi.fn();
const mockDeleteToken = vi.fn();
const mockGetToken = vi.fn();

vi.mock('@/lib/newapi/client', () => ({
    createTokenForCustomer: (...args: unknown[]) => mockCreateToken(...args),
    listTokensForCustomer: (...args: unknown[]) => mockListTokens(...args),
    getTokenKey: (...args: unknown[]) => mockGetTokenKey(...args),
    deleteToken: (...args: unknown[]) => mockDeleteToken(...args),
    getTokenForCustomer: (...args: unknown[]) => mockGetToken(...args),
}));

import {
    getOrCreateSystemToken,
    PORTAL_INTERNAL_TOKEN_NAME,
    PortalSystemTokenError,
    _resetGroupTokenCacheForTest,
} from '@/lib/newapi/system-token';

const USER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function userBase(
    overrides: Partial<{
        newapi_user_id: number | null;
        tenant_id: string | null;
        newapi_access_token: string | null;
        newapi_system_token_value: string | null;
        newapi_system_token_id: string | null;
    }> = {},
) {
    return {
        id: USER_ID,
        status: 'active',
        newapi_user_id: 99,
        newapi_access_token: 'access-stub-32chars-padding-padding',
        newapi_system_token_id: null,
        newapi_system_token_value: null,
        ...overrides,
    };
}

beforeEach(() => {
    vi.clearAllMocks();
    mockPricingBindings.mockResolvedValue([]);
    mockIdentityFindUnique.mockResolvedValue(null);
    mockIdentityUpsert.mockResolvedValue({});
    _resetGroupTokenCacheForTest();
});

describe('system tokens with official customer pricing', () => {
    const binding = {
        tier_key: 'tier-sd',
        public_group: 'SD官转',
        model_groups: ['private-a', 'private-b'],
        status: 'active',
    };
    const token = {
        id: 81,
        user_id: 99,
        name: 'portal-internal-SD官转',
        status: 1,
        group: 'auto',
        auto_groups: ['private-a', 'private-b'],
        cross_group_retry: false,
        unlimited_quota: true,
        expired_time: -1,
    };

    it('creates a scoped auto token for the existing public logical group', async () => {
        mockPricingBindings.mockResolvedValue([binding]);
        mockUserFindUnique.mockResolvedValue(userBase());
        mockListTokens
            .mockResolvedValueOnce({ items: [], total: 0 })
            .mockResolvedValueOnce({ items: [token], total: 1 });
        mockGetTokenKey.mockResolvedValue('p'.repeat(48));
        await expect(getOrCreateSystemToken(USER_ID, 'SD官转')).resolves.toBe('sk-' + 'p'.repeat(48));
        expect(mockCreateToken).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                name: 'portal-internal-SD官转',
                group: 'auto',
                auto_groups: ['private-a', 'private-b'],
                cross_group_retry: false,
            }),
        );
    });

    it('does not reuse a cached public token when the pricing binding becomes active', async () => {
        mockUserFindUnique.mockResolvedValue(userBase());
        mockListTokens.mockResolvedValue({ items: [{ ...token, group: 'SD官转', auto_groups: null }], total: 1 });
        mockGetTokenKey.mockResolvedValue('q'.repeat(48));
        await getOrCreateSystemToken(USER_ID, 'SD官转');
        mockPricingBindings.mockResolvedValue([binding]);
        await expect(getOrCreateSystemToken(USER_ID, 'SD官转')).rejects.toThrow('System token pricing configuration');
        expect(mockGetTokenKey).toHaveBeenCalledTimes(1);
    });

    it('blocks cached service tokens while publication is applying or failed', async () => {
        mockPricingBindings.mockResolvedValue([{ ...binding, status: 'applying' }]);
        await expect(getOrCreateSystemToken(USER_ID, 'SD官转')).rejects.toMatchObject({ status: 503 });
        expect(mockUserFindUnique).not.toHaveBeenCalled();
        expect(mockCreateToken).not.toHaveBeenCalled();
    });

    it('verifies an already persisted primary system token against the scoped binding', async () => {
        mockPricingBindings.mockResolvedValue([{ ...binding, public_group: 'default' }]);
        mockUserFindUnique.mockResolvedValue(
            userBase({ newapi_system_token_id: '81', newapi_system_token_value: 'r'.repeat(48) }),
        );
        mockGetToken.mockResolvedValue(token);
        await expect(getOrCreateSystemToken(USER_ID, 'default')).resolves.toBe('sk-' + 'r'.repeat(48));
        mockGetToken.mockResolvedValue({ ...token, auto_groups: ['private-a'] });
        await expect(getOrCreateSystemToken(USER_ID, 'default')).rejects.toMatchObject({
            code: 'pricing_binding_mismatch',
        });
    });
});

it('requires an explicit routing group instead of inventing default', async () => {
    await expect(getOrCreateSystemToken(USER_ID)).rejects.toMatchObject({ code: 'routing_group_required' });
    expect(mockUserFindUnique).not.toHaveBeenCalled();
    expect(mockCreateToken).not.toHaveBeenCalled();
});

describe('getOrCreateSystemToken — fast path', () => {
    it('returns the existing prefixed value without hitting new-api when system_token_value is set', async () => {
        mockUserFindUnique.mockResolvedValueOnce(
            userBase({ newapi_system_token_id: '777', newapi_system_token_value: 'a'.repeat(48) }),
        );

        const result = await getOrCreateSystemToken(USER_ID, 'default');

        // formatTokenForDisplay prepends sk- to the 48-char raw stored
        // value. The full string must therefore be sk- + 48 chars.
        expect(result).toMatch(/^sk-/);
        expect(result.length).toBe(51);
        expect(mockCreateToken).not.toHaveBeenCalled();
        expect(mockListTokens).not.toHaveBeenCalled();
        expect(mockGetTokenKey).not.toHaveBeenCalled();
    });
});

describe('getOrCreateSystemToken — first-time provision', () => {
    it('runs the 3-step new-api flow and persists the value', async () => {
        mockUserFindUnique.mockResolvedValueOnce(userBase());
        mockCreateToken.mockResolvedValueOnce(undefined);
        mockListTokens.mockResolvedValueOnce({
            items: [
                { id: 100, name: 'something-else' },
                { id: 200, name: PORTAL_INTERNAL_TOKEN_NAME },
            ],
            total: 2,
        });
        mockGetTokenKey.mockResolvedValueOnce('b'.repeat(48));
        mockUserUpdateMany.mockResolvedValueOnce({ count: 1 });

        const result = await getOrCreateSystemToken(USER_ID, 'default');

        expect(mockCreateToken).toHaveBeenCalledTimes(1);
        const [authArg, argsArg] = mockCreateToken.mock.calls[0];
        expect(authArg).toEqual({ accessToken: 'access-stub-32chars-padding-padding', userId: 99 });
        expect(argsArg.name).toBe(PORTAL_INTERNAL_TOKEN_NAME);
        expect(argsArg.unlimited_quota).toBe(true);
        expect(argsArg.expired_time).toBe(-1);

        expect(mockListTokens).toHaveBeenCalledTimes(1);
        expect(mockGetTokenKey).toHaveBeenCalledWith(
            { accessToken: 'access-stub-32chars-padding-padding', userId: 99 },
            200,
        );

        // CAS update with WHERE value=null
        expect(mockUserUpdateMany).toHaveBeenCalledWith({
            where: { id: USER_ID, newapi_system_token_value: null },
            data: { newapi_system_token_id: '200', newapi_system_token_value: 'b'.repeat(48) },
        });

        expect(result).toBe('sk-' + 'b'.repeat(48));
    });

    it('picks the most-recent token id when multiple portal-internal entries exist', async () => {
        mockUserFindUnique.mockResolvedValueOnce(userBase());
        mockCreateToken.mockResolvedValueOnce(undefined);
        mockListTokens.mockResolvedValueOnce({
            items: [
                { id: 100, name: PORTAL_INTERNAL_TOKEN_NAME },
                { id: 300, name: PORTAL_INTERNAL_TOKEN_NAME }, // newest
                { id: 200, name: PORTAL_INTERNAL_TOKEN_NAME },
            ],
            total: 3,
        });
        mockGetTokenKey.mockResolvedValueOnce('c'.repeat(48));
        mockUserUpdateMany.mockResolvedValueOnce({ count: 1 });

        await getOrCreateSystemToken(USER_ID, 'default');

        expect(mockGetTokenKey).toHaveBeenCalledWith(expect.anything(), 300);
    });
});

describe('getOrCreateSystemToken — race-loss path', () => {
    it('cleans up its orphan token + returns the winner-persisted value', async () => {
        // First findUnique: row has no system token yet (we'll race).
        mockUserFindUnique.mockResolvedValueOnce(userBase());
        mockCreateToken.mockResolvedValueOnce(undefined);
        mockListTokens.mockResolvedValueOnce({
            items: [{ id: 555, name: PORTAL_INTERNAL_TOKEN_NAME }],
            total: 1,
        });
        mockGetTokenKey.mockResolvedValueOnce('d'.repeat(48));

        // updateMany: count=0 (some other caller won the race)
        mockUserUpdateMany.mockResolvedValueOnce({ count: 0 });

        // Second findUnique to read the winner's value
        mockUserFindUnique.mockResolvedValueOnce({
            newapi_system_token_value: 'e'.repeat(48),
        });

        // Loser deletes its orphan token
        mockDeleteToken.mockResolvedValueOnce(undefined);

        const result = await getOrCreateSystemToken(USER_ID, 'default');

        expect(mockDeleteToken).toHaveBeenCalledWith(
            { accessToken: 'access-stub-32chars-padding-padding', userId: 99 },
            555,
        );
        expect(result).toBe('sk-' + 'e'.repeat(48));
    });

    it('throws persistence_failed if winner-read still returns null (defensive)', async () => {
        mockUserFindUnique.mockResolvedValueOnce(userBase());
        mockCreateToken.mockResolvedValueOnce(undefined);
        mockListTokens.mockResolvedValueOnce({
            items: [{ id: 9999, name: PORTAL_INTERNAL_TOKEN_NAME }],
            total: 1,
        });
        mockGetTokenKey.mockResolvedValueOnce('f'.repeat(48));
        mockUserUpdateMany.mockResolvedValueOnce({ count: 0 });
        mockUserFindUnique.mockResolvedValueOnce({ newapi_system_token_value: null });
        mockDeleteToken.mockResolvedValueOnce(undefined);

        await expect(getOrCreateSystemToken(USER_ID, 'default')).rejects.toThrow(PortalSystemTokenError);
    });
});

describe('getOrCreateSystemToken — failure modes', () => {
    it('throws user_not_found for unknown user', async () => {
        mockUserFindUnique.mockResolvedValueOnce(null);
        await expect(getOrCreateSystemToken(USER_ID, 'default')).rejects.toMatchObject({
            code: 'user_not_found',
        });
    });

    it('throws user_not_provisioned for partially-onboarded user', async () => {
        mockUserFindUnique.mockResolvedValueOnce(userBase({ newapi_user_id: null, newapi_access_token: null }));
        await expect(getOrCreateSystemToken(USER_ID, 'default')).rejects.toMatchObject({
            code: 'user_not_provisioned',
        });
    });

    it('throws newapi_create_failed when createTokenForCustomer rejects', async () => {
        mockUserFindUnique.mockResolvedValueOnce(userBase());
        mockCreateToken.mockRejectedValueOnce(new Error('500'));
        await expect(getOrCreateSystemToken(USER_ID, 'default')).rejects.toMatchObject({
            code: 'newapi_create_failed',
        });
    });

    it('throws newapi_lookup_failed when listTokensForCustomer rejects', async () => {
        mockUserFindUnique.mockResolvedValueOnce(userBase());
        mockCreateToken.mockResolvedValueOnce(undefined);
        mockListTokens.mockRejectedValueOnce(new Error('502'));
        await expect(getOrCreateSystemToken(USER_ID, 'default')).rejects.toMatchObject({
            code: 'newapi_lookup_failed',
        });
    });

    it('throws newapi_lookup_failed when no portal-internal token surfaces in list', async () => {
        mockUserFindUnique.mockResolvedValueOnce(userBase());
        mockCreateToken.mockResolvedValueOnce(undefined);
        mockListTokens.mockResolvedValueOnce({
            items: [{ id: 1, name: 'random' }],
            total: 1,
        });
        await expect(getOrCreateSystemToken(USER_ID, 'default')).rejects.toMatchObject({
            code: 'newapi_lookup_failed',
        });
    });

    it('throws newapi_lookup_failed when getTokenKey rejects', async () => {
        mockUserFindUnique.mockResolvedValueOnce(userBase());
        mockCreateToken.mockResolvedValueOnce(undefined);
        mockListTokens.mockResolvedValueOnce({
            items: [{ id: 5, name: PORTAL_INTERNAL_TOKEN_NAME }],
            total: 1,
        });
        mockGetTokenKey.mockRejectedValueOnce(new Error('500'));
        await expect(getOrCreateSystemToken(USER_ID, 'default')).rejects.toMatchObject({
            code: 'newapi_lookup_failed',
        });
    });
});

describe('getOrCreateSystemToken — per-group token (Path B)', () => {
    const OFFICIAL_NAME = `${PORTAL_INTERNAL_TOKEN_NAME}-official`;
    const groupUser = () => ({
        id: USER_ID,
        newapi_user_id: 99,
        newapi_access_token: 'access-stub-32chars-padding-padding',
    });

    it('keeps 50-byte names and shortens longer UTF-8 group names deterministically', () => {
        const boundary = '中'.repeat(11) + 'a';
        expect(Buffer.byteLength(`portal-internal-${boundary}`)).toBe(50);
        expect(systemTokenName(boundary)).toBe(`portal-internal-${boundary}`);
        const longName = systemTokenName(boundary + 'b');
        expect(Buffer.byteLength(longName)).toBeLessThanOrEqual(50);
        expect(longName).toMatch(/^portal-internal:[a-f0-9]{32}$/);
        expect(systemTokenName(boundary + 'b', null)).toBe(longName);
        expect(systemTokenName(boundary + 'c')).not.toBe(longName);
        expect(systemTokenName('default')).toBe('portal-internal');
        expect(systemTokenName(boundary + 'b', 'partner')).toMatch(/^portal-internal-p-[a-f0-9]{24}$/);
    });

    it('creates and rediscovers a Studio token with a short name and the complete billing group', async () => {
        const group = 'GPT-测Key试组(99缓存 长名称组)';
        const name = systemTokenName(group);
        mockUserFindUnique.mockResolvedValue(userBase({ tenant_id: null }));
        mockListCustomerTierGroups.mockResolvedValue([{ key: 'gpt-tier', newapi_group: group }]);
        const stored = { id: 42, user_id: 99, name, group, status: 1, unlimited_quota: true, expired_time: -1 };
        mockListTokens.mockResolvedValueOnce({ items: [], total: 0 }).mockResolvedValue({ items: [stored], total: 1 });
        mockGetTokenKey.mockResolvedValue('g'.repeat(48));
        mockCreateToken.mockImplementationOnce(async (_auth, token) => {
            if (Buffer.byteLength(token.name) > 50) throw new Error('name too long');
        });
        await expect(getOrCreateSystemToken(USER_ID, group, null, true)).resolves.toBe('sk-' + 'g'.repeat(48));
        _resetGroupTokenCacheForTest();
        await expect(getOrCreateSystemToken(USER_ID, group, null, true)).resolves.toBe('sk-' + 'g'.repeat(48));
        expect(mockCreateToken).toHaveBeenCalledTimes(1);
        expect(mockCreateToken).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name, group }));
    });

    it("'default' group delegates to the primary (User-row cached) path", async () => {
        mockUserFindUnique.mockResolvedValueOnce(userBase({ newapi_system_token_value: 'a'.repeat(48) }));
        const result = await getOrCreateSystemToken(USER_ID, 'default');
        expect(result).toBe('sk-' + 'a'.repeat(48));
        expect(mockCreateToken).not.toHaveBeenCalled();
        expect(mockListTokens).not.toHaveBeenCalled();
    });

    it('creates a group-pinned portal-internal-{group} token when absent', async () => {
        mockUserFindUnique.mockResolvedValueOnce(groupUser());
        mockListTokens.mockResolvedValueOnce({ items: [{ id: 1, name: 'other' }], total: 1 }); // not found
        mockCreateToken.mockResolvedValueOnce(undefined);
        mockListTokens.mockResolvedValueOnce({ items: [{ id: 42, name: OFFICIAL_NAME }], total: 1 });
        mockGetTokenKey.mockResolvedValueOnce('g'.repeat(48));

        const result = await getOrCreateSystemToken(USER_ID, 'official');

        expect(result).toBe('sk-' + 'g'.repeat(48));
        const [, argsArg] = mockCreateToken.mock.calls[0];
        expect(argsArg.name).toBe(OFFICIAL_NAME);
        expect(argsArg.group).toBe('official'); // ← pins routing + billing
        expect(argsArg.unlimited_quota).toBe(true);
        expect(mockGetTokenKey).toHaveBeenCalledWith(expect.anything(), 42);
    });

    it('reuses an existing group token without creating a new one', async () => {
        mockUserFindUnique.mockResolvedValueOnce(groupUser());
        mockListTokens.mockResolvedValueOnce({ items: [{ id: 7, name: OFFICIAL_NAME }], total: 1 });
        mockGetTokenKey.mockResolvedValueOnce('h'.repeat(48));

        const result = await getOrCreateSystemToken(USER_ID, 'official');

        expect(result).toBe('sk-' + 'h'.repeat(48));
        expect(mockCreateToken).not.toHaveBeenCalled();
        expect(mockGetTokenKey).toHaveBeenCalledWith(expect.anything(), 7);
    });

    it('indexes ordinary group ownership when a Studio caller requests it', async () => {
        const stored = {
            id: 42,
            user_id: 99,
            key: 'gggg**********gggg',
            name: OFFICIAL_NAME,
            status: 1,
            group: 'official',
            unlimited_quota: true,
            expired_time: -1,
        };
        mockUserFindUnique.mockResolvedValue(userBase({ tenant_id: null }));
        mockListTokens.mockResolvedValue({ items: [stored], total: 1 });
        mockListCustomerTierGroups.mockResolvedValue([{ key: 'official-tier', newapi_group: 'official' }]);
        mockGetTokenKey.mockResolvedValue('g'.repeat(48));
        mockGetToken.mockResolvedValue(stored);
        const nativeAuth = vi.fn(async () => new Response('{}', { status: 200 }));
        vi.stubGlobal('fetch', nativeAuth);

        await expect(getOrCreateSystemToken(USER_ID, 'official', null, true)).resolves.toBe('sk-' + 'g'.repeat(48));
        expect(mockIdentityUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { token_id: 42 },
                create: expect.objectContaining({ user_id: USER_ID, tier_key: 'official-tier' }),
            }),
        );

        await expect(getOrCreateSystemToken(USER_ID, 'official', null, true)).resolves.toBe('sk-' + 'g'.repeat(48));
        expect(mockGetToken).toHaveBeenCalledWith(expect.anything(), 42);
        expect(nativeAuth).toHaveBeenCalledTimes(1);
        expect(mockGetTokenKey).toHaveBeenCalledTimes(1);
        mockGetToken.mockResolvedValueOnce({ ...stored, status: 2 });
        await expect(getOrCreateSystemToken(USER_ID, 'official', null, true)).rejects.toMatchObject({
            code: 'pricing_binding_mismatch',
        });
        vi.unstubAllGlobals();
    });

    it('process-caches the group token (no second lookup)', async () => {
        mockUserFindUnique.mockResolvedValue(groupUser());
        mockListTokens.mockResolvedValueOnce({ items: [{ id: 9, name: OFFICIAL_NAME }], total: 1 });
        mockGetTokenKey.mockResolvedValueOnce('i'.repeat(48));

        const first = await getOrCreateSystemToken(USER_ID, 'official');
        const second = await getOrCreateSystemToken(USER_ID, 'official'); // cache hit

        expect(first).toBe(second);
        expect(mockUserFindUnique).toHaveBeenCalledTimes(2);
        expect(mockListTokens).toHaveBeenCalledTimes(1);
    });

    it('indexes a cached ordinary group token after its owner activates a partner tenant', async () => {
        const tenantId = 'bbbbbbbb-aaaa-4ccc-9ddd-eeeeeeeeeeee';
        mockUserFindUnique.mockResolvedValueOnce(groupUser()).mockResolvedValueOnce(userBase({ tenant_id: tenantId }));
        mockListTokens.mockResolvedValueOnce({ items: [{ id: 9, name: OFFICIAL_NAME }], total: 1 });
        mockGetTokenKey.mockResolvedValueOnce('i'.repeat(48));
        mockListCustomerTierGroups.mockResolvedValue([{ key: 'tier-key', newapi_group: 'official' }]);

        const original = await getOrCreateSystemToken(USER_ID, 'official');
        expect(mockIdentityUpsert).not.toHaveBeenCalled();
        await expect(getOrCreateSystemToken(USER_ID, 'official')).resolves.toBe(original);
        expect(mockIdentityUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { token_id: 9 },
                create: expect.objectContaining({ user_id: USER_ID, tier_key: 'tier-key' }),
            }),
        );
        expect(mockListTokens).toHaveBeenCalledTimes(1);
    });

    it('uses a separate ordinary token for a partner who already has a platform price binding', async () => {
        const tenantId = 'bbbbbbbb-aaaa-4ccc-9ddd-eeeeeeeeeeee';
        mockUserFindUnique.mockResolvedValue(userBase({ tenant_id: tenantId }));
        mockListCustomerTierGroups.mockResolvedValue([{ key: 'default-tier', newapi_group: 'default' }]);
        mockListTokens.mockResolvedValueOnce({ items: [], total: 0 });
        mockCreateToken.mockImplementationOnce((_auth, token) => {
            mockListTokens.mockResolvedValueOnce({
                items: [{ ...token, id: 12, user_id: 99, status: 1 }],
                total: 1,
            });
        });
        mockGetTokenKey.mockResolvedValueOnce('k'.repeat(48));

        await expect(getOrCreateSystemToken(USER_ID, 'default', tenantId)).resolves.toBe('sk-' + 'k'.repeat(48));
        expect(mockPricingBindings).not.toHaveBeenCalled();
        expect(mockCreateToken).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                group: 'default',
                name: expect.stringMatching(/^portal-internal-p-[a-f0-9]{24}$/),
            }),
        );
        expect(mockListCustomerTierGroups).toHaveBeenCalledWith(tenantId, USER_ID);
        expect(mockIdentityUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { token_id: 12 } }));
    });

    it('throws user_not_provisioned when the customer has no new-api linkage', async () => {
        mockUserFindUnique.mockResolvedValueOnce({ id: USER_ID, newapi_user_id: null, newapi_access_token: null });
        await expect(getOrCreateSystemToken(USER_ID, 'official')).rejects.toMatchObject({
            code: 'user_not_provisioned',
        });
    });
});
