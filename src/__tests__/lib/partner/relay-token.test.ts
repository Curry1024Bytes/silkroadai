import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NewApiToken } from '@/lib/newapi/client';

const mocks = vi.hoisted(() => ({
    listTokens: vi.fn(),
    createToken: vi.fn(),
    revealKey: vi.fn(),
    mutex: vi.fn(),
}));

vi.mock('@/lib/auth/customer-provisioning-queue', () => ({
    withCustomerProvisioningMutex: mocks.mutex,
}));
vi.mock('@/lib/newapi/client', async (importActual) => ({
    ...(await importActual<typeof import('@/lib/newapi/client')>()),
    listTokensForCustomer: mocks.listTokens,
    createTokenForCustomer: mocks.createToken,
    getTokenKey: mocks.revealKey,
}));

const auth = { userId: 15, accessToken: 'test-access' };
const group = 'billing-group';
const model = 'demo-model';

function tokenFor(modelName: string, patch: Partial<NewApiToken> = {}): NewApiToken {
    const name = createHash('sha256')
        .update(JSON.stringify([group, modelName]))
        .digest('hex')
        .slice(0, 20);
    return {
        id: 99,
        user_id: auth.userId,
        key: 'demo**********real',
        status: 1,
        name: `portal-internal-partner-${name}`,
        created_time: 1000,
        accessed_time: 1000,
        expired_time: -1,
        remain_quota: 0,
        unlimited_quota: true,
        model_limits_enabled: true,
        model_limits: modelName,
        used_quota: 0,
        group,
        allow_ips: null,
        cross_group_retry: false,
        auto_groups: null,
        ...patch,
    };
}

let getPartnerRelayToken: typeof import('@/lib/partner/relay-token').getPartnerRelayToken;

beforeEach(async () => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(10_000);
    const pending = new Map<string, Promise<unknown>>();
    mocks.mutex.mockImplementation((key: string, work: () => Promise<unknown>) => {
        const job = (pending.get(key) ?? Promise.resolve()).then(work);
        pending.set(
            key,
            job.catch(() => undefined),
        );
        return job;
    });
    mocks.listTokens.mockResolvedValue({ items: [tokenFor(model)], total: 1 });
    mocks.revealKey.mockResolvedValue('demo-original-real');
    ({ getPartnerRelayToken } = await import('@/lib/partner/relay-token'));
});

afterEach(() => vi.useRealTimers());

describe('partner relay credentials', () => {
    it('serializes concurrent callers and revalidates the token every 30 seconds without repeatedly revealing it', async () => {
        for (let i = 0; i <= 40; i++) {
            vi.setSystemTime(10_000 + i * 30_000);
            const results = await Promise.all([
                getPartnerRelayToken(auth, group, model),
                getPartnerRelayToken(auth, group, model),
            ]);
            for (const result of results) expect(result).toMatchObject({ tokenId: 99, key: 'sk-demo-original-real' });
        }
        expect(mocks.listTokens).toHaveBeenCalledTimes(41);
        expect(mocks.revealKey).toHaveBeenCalledExactlyOnceWith(auth, 99);
        expect(mocks.createToken).not.toHaveBeenCalled();
    });

    it.each<Partial<NewApiToken>>([
        { user_id: 16 },
        { group: 'other-group' },
        { status: 2 },
        { model_limits_enabled: false },
        { model_limits: 'other-model' },
        { unlimited_quota: false },
        { expired_time: 999999 },
        { allow_ips: '192.0.2.1' },
        { cross_group_retry: true },
        { auto_groups: ['other-group'] },
    ])('rejects a cached credential when the refreshed policy changes to %o', async (patch) => {
        await getPartnerRelayToken(auth, group, model);
        vi.setSystemTime(40_000);
        mocks.listTokens.mockResolvedValueOnce({ items: [tokenFor(model, patch)], total: 1 });

        await expect(getPartnerRelayToken(auth, group, model)).rejects.toMatchObject({ status: 503 });
        expect(mocks.revealKey).toHaveBeenCalledTimes(1);
        await getPartnerRelayToken(auth, group, model);
        expect(mocks.revealKey).toHaveBeenCalledTimes(2);
    });

    it.each<Partial<NewApiToken>>([{ id: 100 }, { created_time: 2000 }, { key: 'neww**********real' }])(
        'reveals the renewed credential when its identity changes to %o',
        async (patch) => {
            await getPartnerRelayToken(auth, group, model);
            vi.setSystemTime(40_000);
            const replacement = tokenFor(model, patch);
            mocks.listTokens.mockResolvedValueOnce({ items: [replacement], total: 1 });
            mocks.revealKey.mockResolvedValueOnce('neww-replaced-real');

            await expect(getPartnerRelayToken(auth, group, model)).resolves.toMatchObject({
                tokenId: replacement.id,
                key: 'sk-neww-replaced-real',
            });
            expect(mocks.revealKey).toHaveBeenLastCalledWith(auth, replacement.id);
        },
    );

    it('creates and retrieves a replacement after deletion', async () => {
        await getPartnerRelayToken(auth, group, model);
        vi.setSystemTime(40_000);
        mocks.listTokens
            .mockResolvedValueOnce({ items: [], total: 0 })
            .mockResolvedValueOnce({ items: [tokenFor(model, { id: 100 })], total: 1 });
        mocks.revealKey.mockResolvedValueOnce('replaced-secret');

        await expect(getPartnerRelayToken(auth, group, model)).resolves.toMatchObject({
            tokenId: 100,
            key: 'sk-replaced-secret',
        });
        expect(mocks.createToken).toHaveBeenCalledOnce();
        expect(mocks.revealKey).toHaveBeenLastCalledWith(auth, 100);
    });

    it('propagates a key reveal failure and retries the verified replacement without falling back to the old secret', async () => {
        await getPartnerRelayToken(auth, group, model);
        vi.setSystemTime(40_000);
        mocks.listTokens.mockResolvedValue({ items: [tokenFor(model, { id: 100 })], total: 1 });
        mocks.revealKey.mockRejectedValueOnce(new Error('rate limited')).mockResolvedValueOnce('renewed-token');

        await expect(getPartnerRelayToken(auth, group, model)).rejects.toThrow('rate limited');
        await expect(getPartnerRelayToken(auth, group, model)).resolves.toMatchObject({
            tokenId: 100,
            key: 'sk-renewed-token',
        });
    });

    it('evicts the least recently used entry individually at the cache size limit', async () => {
        for (let index = 0; index < 1000; index++) {
            const modelName = `model-${index}`;
            mocks.listTokens.mockResolvedValueOnce({ items: [tokenFor(modelName, { id: index + 1 })], total: 1 });
            await getPartnerRelayToken(auth, group, modelName);
        }
        await getPartnerRelayToken(auth, group, 'model-0');
        mocks.listTokens.mockResolvedValueOnce({ items: [tokenFor(model, { id: 1001 })], total: 1 });
        await getPartnerRelayToken(auth, group, model);
        await getPartnerRelayToken(auth, group, 'model-0');
        await getPartnerRelayToken(auth, group, 'model-2');
        expect(mocks.revealKey).toHaveBeenCalledTimes(1001);

        mocks.listTokens.mockResolvedValueOnce({ items: [tokenFor('model-1', { id: 2 })], total: 1 });
        await getPartnerRelayToken(auth, group, 'model-1');
        expect(mocks.revealKey).toHaveBeenCalledTimes(1002);
    });
});
