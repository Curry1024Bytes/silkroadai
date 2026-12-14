import { beforeEach, describe, expect, it, vi } from 'vitest';

// ── prisma mock ──
const mockOAuthFindUnique = vi.fn();
const mockOAuthCreate = vi.fn();
const mockUserFindUnique = vi.fn();
const mockUserCreate = vi.fn();
const mockUserUpdate = vi.fn();
const mockUserDelete = vi.fn();
const mockTokenCreate = vi.fn();
const mockEnqueueCustomerProvisioningJob = vi.fn();
const mockTransaction = vi.fn();
let mockTransactionClient: unknown;

vi.mock('@/lib/db', () => ({
    prisma: {
        pricingPublishCoordinator: { upsert: async () => ({ active_job_id: null }) },
        channelGroupRetirementJob: { findFirst: async () => null },
        channelGroup: { findFirst: async () => ({ id: 'available-tier' }) },
        oAuthAccount: {
            findUnique: (...args: unknown[]) => mockOAuthFindUnique(...args),
            create: (...args: unknown[]) => mockOAuthCreate(...args),
        },
        user: {
            findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
            create: (...args: unknown[]) => mockUserCreate(...args),
            update: (...args: unknown[]) => mockUserUpdate(...args),
            delete: (...args: unknown[]) => mockUserDelete(...args),
        },
        newApiToken: {
            create: (...args: unknown[]) => mockTokenCreate(...args),
        },
        $transaction: (...args: unknown[]) => mockTransaction(...args),
    },
}));

vi.mock('@/lib/auth/customer-provisioning-queue', () => ({
    enqueueCustomerProvisioningJob: (...args: unknown[]) => mockEnqueueCustomerProvisioningJob(...args),
}));

// ── new-api client mock ──
const mockProvision = vi.fn();
const mockSearchUser = vi.fn();
const mockDeleteUser = vi.fn();
vi.mock('@/lib/newapi/client', () => ({
    provisionNewCustomer: (...args: unknown[]) => mockProvision(...args),
    searchUser: (...args: unknown[]) => mockSearchUser(...args),
    deleteUser: (...args: unknown[]) => mockDeleteUser(...args),
}));

const mockGetDefaultChannelGroup = vi.fn();
vi.mock('@/lib/channel-group', () => ({
    getDefaultChannelGroup: (...args: unknown[]) => mockGetDefaultChannelGroup(...args),
}));

import { createOAuthUserWithPassword, linkOrCreateOAuthUser } from '../account-link';

const PROVIDER = 'github';
const ACCOUNT_ID = '12345678';
const EMAIL = 'happy@example.com';
const PORTAL_USER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

beforeEach(() => {
    vi.clearAllMocks();
    process.env.PORTAL_CUSTOMER_PROVISIONING_ENC_KEY = '11'.repeat(32);
    mockTransaction.mockImplementation(async (ops: unknown[] | ((tx: unknown) => Promise<unknown>)) => {
        mockTransactionClient = { ...(await import('@/lib/db')).prisma };
        return typeof ops === 'function' ? ops(mockTransactionClient) : Promise.all(ops);
    });
    mockGetDefaultChannelGroup.mockResolvedValue({
        key: 'gpt特惠分组',
        newapi_group: 'GPT-特惠反代',
        is_default: true,
        enabled: true,
    });
    mockEnqueueCustomerProvisioningJob.mockResolvedValue({ id: 'job-1', status: 'queued' });
});

describe('linkOrCreateOAuthUser (5-branch policy)', () => {
    it('Branch 1: existing oauth_account → return that user without touching anything else', async () => {
        mockOAuthFindUnique.mockResolvedValue({
            user: { id: PORTAL_USER_ID, status: 'active' },
        });

        const result = await linkOrCreateOAuthUser({
            provider: PROVIDER,
            providerAccountId: ACCOUNT_ID,
            email: EMAIL,
        });

        expect(result).toEqual({ ok: true, userId: PORTAL_USER_ID, branch: 1 });
        // No further DB writes — pure login path
        expect(mockOAuthCreate).not.toHaveBeenCalled();
        expect(mockUserCreate).not.toHaveBeenCalled();
        expect(mockUserUpdate).not.toHaveBeenCalled();
        expect(mockProvision).not.toHaveBeenCalled();
    });

    it('Branch 1 (banned variant): existing link to disabled account → account_disabled', async () => {
        mockOAuthFindUnique.mockResolvedValue({
            user: { id: PORTAL_USER_ID, status: 'banned' },
        });

        const result = await linkOrCreateOAuthUser({
            provider: PROVIDER,
            providerAccountId: ACCOUNT_ID,
            email: EMAIL,
        });

        expect(result).toEqual({ ok: false, error: 'account_disabled' });
        expect(mockUserUpdate).not.toHaveBeenCalled();
    });

    it('Branch 2 (link-verified): existing user with email_verified=true → silent oauth_account create, no transaction', async () => {
        mockOAuthFindUnique.mockResolvedValue(null);
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            status: 'active',
            email_verified: true,
        });
        mockOAuthCreate.mockResolvedValue({ id: 'oauth-row-1' });

        const result = await linkOrCreateOAuthUser({
            provider: PROVIDER,
            providerAccountId: ACCOUNT_ID,
            email: EMAIL,
        });

        expect(result).toEqual({ ok: true, userId: PORTAL_USER_ID, branch: 2 });
        expect(mockOAuthCreate).toHaveBeenCalledWith({
            data: {
                user_id: PORTAL_USER_ID,
                provider: PROVIDER,
                provider_account_id: ACCOUNT_ID,
            },
        });
        // single create, not a transaction
        expect(mockTransaction).not.toHaveBeenCalled();
        expect(mockUserUpdate).not.toHaveBeenCalled();
    });

    it('Branch 3 (bootstrap-unverified): existing user with email_verified=false → flips email_verified + links in one transaction', async () => {
        mockOAuthFindUnique.mockResolvedValue(null);
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            status: 'active',
            email_verified: false,
        });

        const result = await linkOrCreateOAuthUser({
            provider: PROVIDER,
            providerAccountId: ACCOUNT_ID,
            email: EMAIL,
        });

        expect(result).toEqual({ ok: true, userId: PORTAL_USER_ID, branch: 3 });
        expect(mockTransaction).toHaveBeenCalledTimes(1);
        expect(mockUserUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: PORTAL_USER_ID },
                data: expect.objectContaining({
                    email_verified: true,
                    email_verified_at: expect.any(Date),
                }),
            }),
        );
        expect(mockOAuthCreate).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    user_id: PORTAL_USER_ID,
                    provider: PROVIDER,
                    provider_account_id: ACCOUNT_ID,
                }),
            }),
        );
    });

    it('Branch 4 (fresh signup): creates user, OAuth link, and queued provisioning job atomically', async () => {
        const NEW_USER_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
        mockOAuthFindUnique.mockResolvedValue(null);
        mockUserFindUnique.mockResolvedValue(null);
        mockUserCreate.mockResolvedValue({ id: NEW_USER_ID, session_token_version: 1 });

        const result = await createOAuthUserWithPassword(
            {
                provider: PROVIDER,
                providerAccountId: ACCOUNT_ID,
                email: 'newbie@example.com',
                nameHint: 'Newbie User',
            },
            'test-hash',
        );

        expect(result).toEqual({ ok: true, userId: NEW_USER_ID, tokenVersion: 1 });
        // user.create with password_hash set + email_verified=true + nested oauth link
        expect(mockUserCreate).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    email: 'newbie@example.com',
                    password_hash: 'test-hash',
                    nickname: 'Newbie User',
                    email_verified: true,
                    oauth_accounts: {
                        create: expect.objectContaining({
                            provider: PROVIDER,
                            provider_account_id: ACCOUNT_ID,
                        }),
                    },
                }),
            }),
        );
        expect(mockProvision).not.toHaveBeenCalled();
        expect(mockEnqueueCustomerProvisioningJob).toHaveBeenCalledWith(
            mockTransactionClient,
            expect.objectContaining({
                userId: NEW_USER_ID,
                email: 'newbie@example.com',
                tierKey: 'gpt特惠分组',
                newapiGroup: 'GPT-特惠反代',
            }),
        );
    });

    it('Branch 4 rejects before creating a user when the default tier is invalid', async () => {
        mockOAuthFindUnique.mockResolvedValue(null);
        mockUserFindUnique.mockResolvedValue(null);
        mockGetDefaultChannelGroup.mockRejectedValue(new Error('duplicate defaults'));
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        const result = await createOAuthUserWithPassword(
            {
                provider: PROVIDER,
                providerAccountId: ACCOUNT_ID,
                email: 'no-tier@example.com',
            },
            'test-hash',
        );

        expect(result).toEqual({ ok: false, error: 'provisioning_failed' });
        expect(mockUserCreate).not.toHaveBeenCalled();
        expect(mockProvision).not.toHaveBeenCalled();
        errSpy.mockRestore();
    });

    it('Branch 4 nameHint truncated to 64 chars', async () => {
        mockOAuthFindUnique.mockResolvedValue(null);
        mockUserFindUnique.mockResolvedValue(null);
        mockUserCreate.mockResolvedValue({ id: 'newid' });

        const longName = 'x'.repeat(80);
        await createOAuthUserWithPassword(
            {
                provider: PROVIDER,
                providerAccountId: ACCOUNT_ID,
                email: 'newbie@example.com',
                nameHint: longName,
            },
            'test-hash',
        );
        expect(mockUserCreate).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ nickname: 'x'.repeat(64) }),
            }),
        );
    });

    it('Branch 4 Google signup uses the same resolved default group and tier', async () => {
        mockOAuthFindUnique.mockResolvedValue(null);
        mockUserFindUnique.mockResolvedValue(null);
        mockUserCreate.mockResolvedValue({ id: 'google-new-id', session_token_version: 1 });

        const result = await createOAuthUserWithPassword(
            {
                provider: 'google',
                providerAccountId: 'google-sub-1',
                email: 'google-new@example.com',
            },
            'test-hash',
        );

        expect(result).toEqual({ ok: true, userId: 'google-new-id', tokenVersion: 1 });
        expect(mockProvision).not.toHaveBeenCalled();
        expect(mockEnqueueCustomerProvisioningJob).toHaveBeenCalledWith(
            mockTransactionClient,
            expect.objectContaining({ tierKey: 'gpt特惠分组', newapiGroup: 'GPT-特惠反代' }),
        );
    });

    it('Branch 4 rolls back the portal user, OAuth link, and job when the transaction fails', async () => {
        const NEW_USER_ID = 'cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa';
        mockOAuthFindUnique.mockResolvedValue(null);
        mockUserFindUnique.mockResolvedValue(null);
        mockUserCreate.mockResolvedValue({ id: NEW_USER_ID, session_token_version: 1 });
        mockEnqueueCustomerProvisioningJob.mockRejectedValue(new Error('DB transient'));
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        const result = await createOAuthUserWithPassword(
            {
                provider: PROVIDER,
                providerAccountId: ACCOUNT_ID,
                email: 'unlucky@example.com',
            },
            'test-hash',
        );

        expect(result).toEqual({ ok: false, error: 'provisioning_failed' });
        expect(mockUserDelete).not.toHaveBeenCalled();
        expect(mockProvision).not.toHaveBeenCalled();
        errSpy.mockRestore();
    });

    it('Branch 4 rollback: job write failure does not call new-api', async () => {
        const NEW_USER_ID = 'dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb';
        mockOAuthFindUnique.mockResolvedValue(null);
        mockUserFindUnique.mockResolvedValue(null);
        mockUserCreate.mockResolvedValue({ id: NEW_USER_ID, session_token_version: 1 });
        mockEnqueueCustomerProvisioningJob.mockRejectedValueOnce(new Error('DB transient'));
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        const result = await createOAuthUserWithPassword(
            {
                provider: PROVIDER,
                providerAccountId: ACCOUNT_ID,
                email: 'cascade@example.com',
            },
            'test-hash',
        );

        expect(result).toEqual({ ok: false, error: 'provisioning_failed' });
        expect(mockDeleteUser).not.toHaveBeenCalled();
        expect(mockProvision).not.toHaveBeenCalled();
        errSpy.mockRestore();
    });

    it('a replay after registration cannot change the existing user or create a second job', async () => {
        mockUserCreate.mockRejectedValueOnce({ code: 'P2002' });
        const result = await createOAuthUserWithPassword(
            { provider: PROVIDER, providerAccountId: ACCOUNT_ID, email: EMAIL },
            'other-hash',
        );
        expect(result).toEqual({ ok: false, error: 'link_conflict' });
        expect(mockUserUpdate).not.toHaveBeenCalled();
        expect(mockOAuthCreate).not.toHaveBeenCalled();
        expect(mockEnqueueCustomerProvisioningJob).not.toHaveBeenCalled();
    });

    it('Branch 5 (link conflict): oauth_account.create throws → link_conflict', async () => {
        mockOAuthFindUnique.mockResolvedValue(null);
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            status: 'active',
            email_verified: true,
        });
        mockOAuthCreate.mockRejectedValue(new Error('P2002 unique constraint'));

        const result = await linkOrCreateOAuthUser({
            provider: PROVIDER,
            providerAccountId: ACCOUNT_ID,
            email: EMAIL,
        });

        expect(result).toEqual({ ok: false, error: 'link_conflict' });
    });

    it('Banned-by-email: branch 2/3 entry refuses to log in disabled accounts', async () => {
        mockOAuthFindUnique.mockResolvedValue(null);
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            status: 'banned',
            email_verified: true,
        });

        const result = await linkOrCreateOAuthUser({
            provider: PROVIDER,
            providerAccountId: ACCOUNT_ID,
            email: EMAIL,
        });

        expect(result).toEqual({ ok: false, error: 'account_disabled' });
        expect(mockOAuthCreate).not.toHaveBeenCalled();
    });
});

describe('linkOrCreateOAuthUser — signup_disabled gate (P6b-2 §3.2)', () => {
    it('Branch 4 blocked: brand-new email + signupEnabled=false → signup_disabled, NO user created', async () => {
        mockOAuthFindUnique.mockResolvedValue(null);
        mockUserFindUnique.mockResolvedValue(null); // brand new email → would be branch 4

        const result = await linkOrCreateOAuthUser(
            { provider: PROVIDER, providerAccountId: ACCOUNT_ID, email: 'newbie@example.com' },
            'tenant-7',
            false, // tenant has self-serve signup OFF
        );

        expect(result).toEqual({ ok: false, error: 'signup_disabled' });
        expect(mockUserCreate).not.toHaveBeenCalled();
        expect(mockProvision).not.toHaveBeenCalled();
    });

    it('existing user (branch 1) still logs in even when signupEnabled=false', async () => {
        mockOAuthFindUnique.mockResolvedValue({
            user: { id: PORTAL_USER_ID, status: 'active', tenant_id: 'tenant-7' },
        });

        const result = await linkOrCreateOAuthUser(
            { provider: PROVIDER, providerAccountId: ACCOUNT_ID, email: EMAIL },
            'tenant-7',
            false,
        );

        expect(result).toEqual({ ok: true, userId: PORTAL_USER_ID, branch: 1 });
    });

    it('existing verified user (branch 2) still links even when signupEnabled=false', async () => {
        mockOAuthFindUnique.mockResolvedValue(null);
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            status: 'active',
            tenant_id: 'tenant-7',
            email_verified: true,
        });
        mockOAuthCreate.mockResolvedValue({ id: 'oauth-row-1' });

        const result = await linkOrCreateOAuthUser(
            { provider: PROVIDER, providerAccountId: ACCOUNT_ID, email: EMAIL },
            'tenant-7',
            false,
        );

        expect(result).toEqual({ ok: true, userId: PORTAL_USER_ID, branch: 2 });
    });

    it('defaults to allowing signup when the 3rd arg is omitted (back-compat)', async () => {
        mockOAuthFindUnique.mockResolvedValue(null);
        mockUserFindUnique.mockResolvedValue(null);
        mockUserCreate.mockResolvedValue({ id: 'new-id' });
        mockProvision.mockResolvedValue({
            newapi_user_id: 1,
            newapi_username: 'c-new-id',
            newapi_access_token: 'a',
            newapi_token_id: 1,
            newapi_token_value: 'sk',
        });

        const result = await linkOrCreateOAuthUser({
            provider: PROVIDER,
            providerAccountId: ACCOUNT_ID,
            email: 'newbie@example.com',
        });

        expect(result).toEqual({ ok: true, branch: 4 });
        expect(mockUserCreate).not.toHaveBeenCalled();
        expect(mockEnqueueCustomerProvisioningJob).not.toHaveBeenCalled();
    });
});
