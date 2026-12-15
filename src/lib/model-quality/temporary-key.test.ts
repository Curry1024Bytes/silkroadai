import type { ModelQualityRoundKey } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    updateMany: vi.fn(),
    upsert: vi.fn(),
    deleteMany: vi.fn(),
    user: vi.fn(),
    create: vi.fn(),
    list: vi.fn(),
    get: vi.fn(),
    key: vi.fn(),
    batch: vi.fn(),
    revokeBatch: vi.fn(),
    identity: vi.fn(),
    delete: vi.fn(),
    inspect: vi.fn(),
    configuredOwner: vi.fn(),
}));

vi.mock('@/lib/db', () => {
    const tokenStore = { upsert: mocks.upsert, deleteMany: mocks.deleteMany };
    const roundStore = { findUnique: mocks.findUnique, findFirst: mocks.findFirst, updateMany: mocks.updateMany };
    const tx = { newApiToken: tokenStore, modelQualityRoundKey: roundStore };
    return {
        prisma: {
            ...tx,
            user: { findFirst: mocks.user },
            $transaction: (callback: (db: typeof tx) => unknown) => callback(tx),
        },
    };
});
vi.mock('@/lib/newapi/client', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/newapi/client')>()),
    createTokenForCustomer: mocks.create,
    listTokensForCustomer: mocks.list,
    getTokenForCustomer: mocks.get,
    getTokenKey: mocks.key,
    getProbeTokenKeys: mocks.batch,
    revokeProbeBatch: mocks.revokeBatch,
    getTokenRevocationCustomerIdentity: mocks.identity,
    deleteTokenForCustomerStrict: mocks.delete,
}));
vi.mock('@/lib/newapi/token-revocation', () => ({ inspectStoredCustomerToken: mocks.inspect }));
vi.mock('./settings', () => ({
    readQualityMonitorOwnerId: async () => mocks.configuredOwner(),
    readQualityMonitorSettings: async () => ({ accountId: mocks.configuredOwner() }),
}));

import { findQualityMonitorAccount, listQualityMonitorAccounts, loadQualityMonitorAccount } from './targets';
import { cleanupProbeLeases, deleteRoundCredential, getRoundCredential, getProbeCredentials } from './temporary-key';

const OWNER = 'a8d35cd5-5548-40dd-8cd1-49b431aec518';
const ID = 'e582de5c-5214-46b0-8182-bc93b1114288';
const KEY = 'Abc123'.repeat(8);
const TOKEN = 58;
const NEWAPI_USER = 73;
const QUOTA = 500;

let lease: ModelQualityRoundKey;

function token(extra = {}) {
    return {
        id: TOKEN,
        user_id: NEWAPI_USER,
        key: 'masked',
        status: 1,
        name: lease.token_name,
        created_time: Math.floor(lease.scheduled_at.getTime() / 1000),
        accessed_time: 0,
        expired_time: Math.floor(lease.expires_at.getTime() / 1000),
        remain_quota: lease.quota ?? 0,
        unlimited_quota: lease.quota === null,
        model_limits_enabled: true,
        model_limits: lease.model_slug,
        used_quota: 0,
        group: lease.newapi_group,
        ...extra,
    };
}

beforeEach(() => {
    vi.resetAllMocks();
    lease = {
        id: ID,
        config_id: '1d97ee2d-30b3-4fa0-81c5-d0962554576b',
        scheduled_at: new Date(Date.now() - 1000),
        portal_user_id: OWNER,
        newapi_user_id: NEWAPI_USER,
        newapi_group: 'official-native',
        group_key: 'official',
        model_slug: 'claude-opus-4-7',
        token_name: 'quality-round-e582de5c521446b08182bc93b1114288',
        quota: QUOTA,
        created_at: new Date(Date.now() - 500),
        expires_at: new Date(Date.now() + 60 * 60_000),
        create_attempted_at: null,
        newapi_token_id: null,
        deleted_at: null,
        last_cleanup_at: null,
    };
    mocks.findUnique.mockImplementation(async () => ({ ...lease }));
    mocks.findFirst.mockResolvedValue({ id: ID });
    mocks.updateMany.mockImplementation(async ({ where, data }) => {
        if (where.quota !== lease.quota) return { count: 0 };
        if (where.create_attempted_at === null && lease.create_attempted_at) return { count: 0 };
        if (where.last_cleanup_at !== lease.last_cleanup_at || lease.deleted_at) return { count: 0 };
        Object.assign(lease, data);
        return { count: 1 };
    });
    mocks.upsert.mockImplementation(async ({ create }) => create);
    mocks.configuredOwner.mockReturnValue(OWNER);
    mocks.user.mockImplementation(async ({ where }) =>
        where.id === OWNER ? { id: OWNER, newapi_user_id: NEWAPI_USER, newapi_access_token: 'test-PAT' } : null,
    );
    mocks.identity.mockResolvedValue({ id: NEWAPI_USER, status: 1 });
    mocks.get.mockImplementation(async () => token());
    mocks.key.mockResolvedValue(KEY);
    mocks.list
        .mockResolvedValue({ total: 1, items: [{ id: TOKEN, user_id: NEWAPI_USER, name: lease.token_name }] })
        .mockResolvedValueOnce({ total: 0, items: [] });
});

describe('quality monitor account', () => {
    it('lists only the designated superadmin and rejects a different account for execution', async () => {
        mocks.user.mockResolvedValueOnce({
            id: OWNER,
            email: 'owner@example.com',
            admin_alias: 'Platform owner',
            newapi_user_id: NEWAPI_USER,
            newapi_access_token: 'test-PAT',
        });
        await expect(listQualityMonitorAccounts()).resolves.toEqual([
            { id: OWNER, label: 'Platform owner (owner@example.com)' },
        ]);
        expect(mocks.user).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ id: OWNER, role: 'superadmin' }) }),
        );
        mocks.user.mockClear();
        await expect(findQualityMonitorAccount(ID)).resolves.toBeNull();
        expect(mocks.user).not.toHaveBeenCalled();
    });

    it('requires an unresolved persisted lease to use a previously configured owner', async () => {
        mocks.configuredOwner.mockReturnValue(null);
        await expect(loadQualityMonitorAccount()).resolves.toBeNull();
        await expect(loadQualityMonitorAccount(OWNER)).resolves.toMatchObject({ portalUserId: OWNER });
        expect(mocks.findFirst).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { portal_user_id: OWNER, newapi_user_id: NEWAPI_USER, deleted_at: null },
            }),
        );
        mocks.findFirst.mockResolvedValue(null);
        await expect(loadQualityMonitorAccount(OWNER)).resolves.toBeNull();
    });
});

describe('temporary quality round keys', () => {
    it('records intent before create and recovers the exact token after an ambiguous response', async () => {
        mocks.create.mockImplementation(async () => {
            expect(lease.create_attempted_at).toBeInstanceOf(Date);
            throw new Error('lost reply');
        });
        await expect(getRoundCredential(lease)).resolves.toEqual({
            key: 'sk-' + KEY,
            newapiUserId: NEWAPI_USER,
            newapiTokenId: TOKEN,
        });
        expect(mocks.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: NEWAPI_USER }), {
            name: lease.token_name,
            group: lease.newapi_group,
            model_limits_enabled: true,
            model_limits: lease.model_slug,
            expired_time: token().expired_time,
            unlimited_quota: false,
            remain_quota: QUOTA,
        });
        expect(lease.newapi_token_id).toBe(TOKEN);
        expect(mocks.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({ user_id: OWNER, status: 'disabled', newapi_token_value: KEY }),
            }),
        );
        mocks.get.mockResolvedValue(token({ remain_quota: 300, used_quota: 200 }));
        await expect(getRoundCredential(lease)).resolves.toMatchObject({ newapiTokenId: TOKEN });
        expect(mocks.create).toHaveBeenCalledTimes(1);
    });

    it('creates an unlimited key scoped to the account, concrete group and one model with an expiry', async () => {
        lease.quota = null;
        lease.scheduled_at = new Date(lease.created_at.getTime() - 8 * 60 * 60_000);
        await expect(getRoundCredential(lease)).resolves.toMatchObject({
            newapiUserId: NEWAPI_USER,
            newapiTokenId: TOKEN,
        });
        expect(mocks.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: NEWAPI_USER }), {
            name: lease.token_name,
            group: lease.newapi_group,
            model_limits_enabled: true,
            model_limits: lease.model_slug,
            expired_time: token().expired_time,
            unlimited_quota: true,
            remain_quota: 0,
        });
        mocks.get.mockResolvedValue(token({ remain_quota: -200, used_quota: 200 }));
        await expect(getRoundCredential(lease)).resolves.toMatchObject({ newapiTokenId: TOKEN });
        expect(mocks.create).toHaveBeenCalledTimes(1);
    });

    it('rejects a key lease longer than two hours from its creation time', async () => {
        lease.quota = null;
        lease.expires_at = new Date(lease.created_at.getTime() + 2 * 60 * 60_000 + 1_000);
        await expect(getRoundCredential(lease)).resolves.toBeNull();
        expect(mocks.create).not.toHaveBeenCalled();
    });

    it('allows only the atomic intent winner to send a create POST', async () => {
        mocks.list.mockReset().mockResolvedValue({ total: 0, items: [] });
        await Promise.all([getRoundCredential(lease), getRoundCredential(lease)]);
        expect(mocks.create).toHaveBeenCalledTimes(1);
    });

    it('keeps looking instead of resending an ambiguous create or taking a pre-existing name', async () => {
        mocks.create.mockRejectedValue(new Error('timed out'));
        mocks.list.mockReset().mockResolvedValue({ total: 0, items: [] });
        await expect(getRoundCredential(lease)).resolves.toBeNull();
        await expect(getRoundCredential(lease)).resolves.toBeNull();
        expect(mocks.create).toHaveBeenCalledTimes(1);
        lease.create_attempted_at = null;
        mocks.list.mockResolvedValue({ total: 1, items: [token()] });
        await expect(getRoundCredential(lease)).resolves.toBeNull();
        expect(mocks.create).toHaveBeenCalledTimes(1);
        expect(mocks.key).not.toHaveBeenCalled();
    });

    it('enumerates every page and rejects a duplicate exact name', async () => {
        lease.create_attempted_at = new Date();
        const firstPage = Array.from({ length: 100 }, (_, index) => token({ id: 100 + index, name: 'ordinary' }));
        mocks.list
            .mockReset()
            .mockResolvedValueOnce({ total: 101, items: firstPage })
            .mockResolvedValueOnce({ total: 101, items: [token()] });
        await expect(getRoundCredential(lease)).resolves.toMatchObject({ newapiTokenId: TOKEN });
        expect(mocks.list).toHaveBeenCalledWith(expect.anything(), 2, 100);
        lease.newapi_token_id = null;
        mocks.list.mockReset().mockResolvedValue({ total: 2, items: [token(), token({ id: TOKEN + 1 })] });
        await expect(getRoundCredential(lease)).resolves.toBeNull();
        expect(mocks.key).toHaveBeenCalledTimes(1);
    });

    it.each([
        { user_id: NEWAPI_USER + 1 },
        { id: TOKEN + 1 },
        { group: 'another-group' },
        { model_limits: 'claude-opus-4-7,gpt-5.6-sol' },
        { model_limits_enabled: false },
        { expired_time: -1 },
        { unlimited_quota: true },
        { remain_quota: QUOTA + 1 },
        { status: 2 },
    ])('rejects mismatched native token metadata %j', async (wrong) => {
        mocks.get.mockResolvedValue(token(wrong));
        await expect(getRoundCredential(lease)).resolves.toBeNull();
        expect(mocks.key).not.toHaveBeenCalled();
        expect(mocks.upsert).not.toHaveBeenCalled();
    });

    it('never mirrors a masked or malformed key', async () => {
        mocks.key.mockResolvedValue('abc***xyz');
        await expect(getRoundCredential(lease)).resolves.toBeNull();
        expect(lease.newapi_token_id).toBe(TOKEN);
        expect(mocks.upsert).not.toHaveBeenCalled();
    });

    it('does not issue when cleanup owns the lease, the reserved quota differs or the owner changed', async () => {
        lease.last_cleanup_at = new Date();
        await expect(getRoundCredential(lease)).resolves.toBeNull();
        lease.last_cleanup_at = null;
        await expect(getRoundCredential({ ...lease, quota: null })).resolves.toBeNull();
        mocks.identity.mockResolvedValue({ id: NEWAPI_USER + 1, status: 1 });
        await expect(getRoundCredential(lease)).resolves.toBeNull();
        expect(mocks.create).not.toHaveBeenCalled();
    });

    it.each([QUOTA, null])(
        'cleans up under the original owner and verifies absence for stored quota %s',
        async (quota) => {
            lease.quota = quota;
            lease.newapi_token_id = TOKEN;
            lease.create_attempted_at = new Date();
            lease.last_cleanup_at = new Date();
            mocks.configuredOwner.mockReturnValue(null);
            mocks.delete.mockRejectedValue(new Error('lost delete reply'));
            mocks.inspect.mockResolvedValue({ state: 'present' });
            mocks.get.mockResolvedValue(
                quota === null
                    ? token({ remain_quota: -1000, used_quota: 1000 })
                    : token({ remain_quota: 0, used_quota: quota, status: 4 }),
            );
            await expect(deleteRoundCredential(lease)).resolves.toBe(false);
            expect(lease.deleted_at).toBeNull();
            expect(mocks.deleteMany).not.toHaveBeenCalled();
            mocks.inspect.mockResolvedValueOnce({ state: 'present' }).mockResolvedValueOnce({ state: 'missing' });
            await expect(deleteRoundCredential(lease)).resolves.toBe(true);
            expect(lease.deleted_at).toBeInstanceOf(Date);
            expect(mocks.deleteMany).toHaveBeenCalledExactlyOnceWith({
                where: {
                    newapi_token_id: TOKEN,
                    user_id: OWNER,
                    key_alias: lease.token_name,
                    tier: lease.group_key,
                    status: 'disabled',
                },
            });
        },
    );

    it('fails closed when readback says an unlimited round key is finite', async () => {
        lease.quota = null;
        mocks.get.mockResolvedValue(token({ unlimited_quota: false }));
        await expect(getRoundCredential(lease)).resolves.toBeNull();
        expect(mocks.key).not.toHaveBeenCalled();
        lease.newapi_token_id = TOKEN;
        lease.last_cleanup_at = new Date();
        mocks.inspect.mockResolvedValue({ state: 'present' });
        await expect(deleteRoundCredential(lease)).resolves.toBe(false);
        expect(mocks.delete).not.toHaveBeenCalled();
    });

    it('does not delete a different native key even when an ID was recorded', async () => {
        lease.newapi_token_id = TOKEN;
        lease.create_attempted_at = new Date();
        lease.last_cleanup_at = new Date();
        mocks.inspect.mockResolvedValue({ state: 'present' });
        mocks.get.mockResolvedValue(token({ name: 'ordinary-customer-key' }));
        await expect(deleteRoundCredential(lease)).resolves.toBe(false);
        expect(mocks.delete).not.toHaveBeenCalled();
        expect(mocks.deleteMany).not.toHaveBeenCalled();
    });

    it('retains an unlocated create for later cleanup and accepts authoritative absence after expiry', async () => {
        lease.create_attempted_at = new Date();
        lease.last_cleanup_at = new Date();
        mocks.list.mockReset().mockResolvedValue({ total: 0, items: [] });
        await expect(deleteRoundCredential(lease)).resolves.toBe(false);
        expect(lease.deleted_at).toBeNull();
        lease.expires_at = new Date(lease.created_at.getTime() + 100);
        await expect(deleteRoundCredential(lease)).resolves.toBe(true);
        expect(mocks.delete).not.toHaveBeenCalled();
    });
});

describe('scheduled platform probe batches', () => {
    it('uses the verified owner and never sends an individual reveal when a batch is rate limited', async () => {
        lease.config_id = null;
        mocks.batch.mockRejectedValueOnce(new Error('rate limited'));
        await expect(getProbeCredentials([lease])).rejects.toThrow('rate limited');
        expect(mocks.batch).toHaveBeenCalledWith(expect.objectContaining({ userId: NEWAPI_USER }), [TOKEN]);
        expect(mocks.key).not.toHaveBeenCalled();
    });
    it('requires matching lease ownership and model restrictions before batching', async () => {
        lease.config_id = null;
        expect((await getProbeCredentials([lease, { ...lease, newapi_user_id: 9 }])).size).toBe(0);
        expect(mocks.batch).not.toHaveBeenCalled();
        mocks.batch.mockResolvedValueOnce({ [TOKEN]: KEY });
        expect((await getProbeCredentials([lease])).get(ID)?.newapiTokenId).toBe(TOKEN);
        expect(mocks.key).not.toHaveBeenCalled();
    });
});

describe('probe cleanup by verified owner inventory', () => {
    beforeEach(() => {
        lease.config_id = null;
        lease.create_attempted_at = new Date();
        lease.newapi_token_id = TOKEN;
        lease.last_cleanup_at = new Date();
        mocks.list.mockReset();
    });
    it('accepts a lost response only after confirmed absence and leaves unrelated tokens intact', async () => {
        const other = token({ name: 'unrelated', id: 12345 });
        mocks.list
            .mockResolvedValueOnce({ total: 2, items: [other, token()] })
            .mockResolvedValueOnce({ total: 1, items: [other] });
        mocks.revokeBatch.mockRejectedValueOnce(new Error('timeout'));
        await cleanupProbeLeases([lease]);
        expect(mocks.revokeBatch).toHaveBeenCalledWith(expect.objectContaining({ userId: NEWAPI_USER }), [TOKEN]);
        expect(mocks.identity).toHaveBeenCalledOnce();
        expect(mocks.deleteMany).toHaveBeenCalledOnce();
    });
    it('does not finalize a token still present after batch deletion', async () => {
        mocks.list.mockResolvedValue({ total: 1, items: [token()] });
        await cleanupProbeLeases([lease]);
        expect(mocks.revokeBatch).toHaveBeenCalledOnce();
        expect(mocks.deleteMany).not.toHaveBeenCalled();
    });
    it('rejects changed restrictions without deleting the key', async () => {
        mocks.list.mockResolvedValue({ total: 1, items: [token({ model_limits: 'other-model' })] });
        await cleanupProbeLeases([lease]);
        expect(mocks.revokeBatch).not.toHaveBeenCalled();
        expect(mocks.deleteMany).not.toHaveBeenCalled();
    });
});
