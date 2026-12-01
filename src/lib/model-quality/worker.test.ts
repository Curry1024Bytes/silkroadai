import { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cnyToQuota } from '@/lib/newapi/quota-units';

const mocks = vi.hoisted(() => ({
    update: vi.fn(),
    find: vi.fn(),
    pending: vi.fn(),
    enqueue: vi.fn(),
    configs: vi.fn(),
    liveConfig: vi.fn(),
    aggregate: vi.fn(),
    lock: vi.fn(),
    prune: vi.fn(),
    refund: vi.fn(),
    probe: vi.fn(),
    logs: vi.fn(),
    target: vi.fn(),
    credential: vi.fn(),
    account: vi.fn(),
    findRound: vi.fn(),
    findCleanup: vi.fn(),
    createRound: vi.fn(),
    markCleanup: vi.fn(),
    deleteCredential: vi.fn(),
}));

const db = vi.hoisted(() => ({
    modelQualityCheck: {
        updateMany: mocks.update,
        findFirst: mocks.find,
        findMany: mocks.pending,
        createMany: mocks.enqueue,
        aggregate: mocks.aggregate,
        deleteMany: mocks.prune,
    },
    modelQualityConfig: { findMany: mocks.configs, findUnique: mocks.liveConfig },
    modelQualityRoundKey: { findUnique: mocks.findRound, create: mocks.createRound, update: mocks.markCleanup },
    rechargeLog: { findFirst: mocks.refund },
    $queryRaw: mocks.lock,
}));

vi.mock('@/lib/db', () => ({ prisma: { ...db, $transaction: (run: (tx: typeof db) => unknown) => run(db) } }));
vi.mock('@/lib/newapi/client', () => ({ queryLogs: mocks.logs }));
vi.mock('./protocol', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./protocol')>()),
    executeQualityProbe: mocks.probe,
}));
vi.mock('./targets', () => ({ qualityTarget: mocks.target, loadQualityMonitorAccount: mocks.account }));
vi.mock('./temporary-key', () => ({
    getRoundCredential: mocks.credential,
    deleteRoundCredential: mocks.deleteCredential,
}));

import { runModelQualityWorker } from './worker';

const now = new Date('2026-11-30T16:03:00Z');
const window = new Date('2026-11-30T16:00:00Z');
const monitorUserId = 'ae690cae-a95e-4b2d-ab99-6bea2cc77239';
const config = {
    id: 'config-id',
    group_id: 'group-id',
    model_id: 'model-id',
    token_id: 'legacy-token-id',
    enabled: false,
    protocol: 'responses',
    daily_budget_cny: new Prisma.Decimal(1),
    reserve_per_check_cny: new Prisma.Decimal(0.2),
    updated_at: window,
};
const task = { id: 'check-id', config_id: config.id, config, kind: 'reasoning', scheduled_at: window };
const round = {
    id: 'round-id',
    config_id: config.id,
    scheduled_at: window,
    portal_user_id: monitorUserId,
    newapi_user_id: 123,
    newapi_group: 'group-native',
    group_key: 'group-key',
    model_slug: 'gpt-probe-model',
    token_name: 'quality-round-fake',
    quota: cnyToQuota(0.4),
    expires_at: new Date('2026-11-30T17:13:00Z'),
    deleted_at: null,
    last_cleanup_at: null,
    create_attempted_at: null,
    newapi_token_id: null,
};
const prior = {
    id: 'pending-id',
    state: 'incomplete',
    started_at: new Date('2026-11-30T15:30:00Z'),
    finished_at: new Date('2026-11-30T15:35:00Z'),
    newapi_user_id: 123,
    newapi_token_id: 456,
    newapi_group: 'group-native',
    request_id: 'req-good',
    response_id: 'resp-good',
    last_reconcile_at: null,
    proxy_retried: false,
};

beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    vi.stubEnv('MODEL_QUALITY_ENABLED', 'true');
    vi.stubEnv('MODEL_QUALITY_MONITOR_USER_ID', monitorUserId);
    vi.stubEnv('MODEL_QUALITY_API_ORIGIN', 'http://127.0.0.1:3002');
    vi.stubEnv('PORTAL_SCHEDULERS', '');
    vi.stubEnv('PORTAL_FLAVOR', '');
    mocks.update.mockResolvedValue({ count: 1 });
    mocks.configs.mockResolvedValue([]);
    mocks.pending.mockResolvedValue([]);
    mocks.find.mockImplementation(async (args) => (args.include ? task : null));
    mocks.liveConfig.mockResolvedValue(config);
    mocks.lock.mockImplementation(async (sql) =>
        sql[0].includes('FROM model_quality_round_keys lease') ? mocks.findCleanup() : [{ id: 'locked' }],
    );
    mocks.aggregate.mockResolvedValue({ _sum: { actual_cny: null, reservation_cny: null } });
    mocks.target.mockResolvedValue({
        protocol: 'responses',
        newapiGroup: 'group-native',
        groupKey: 'group-key',
        modelSlug: 'gpt-probe-model',
    });
    mocks.account.mockResolvedValue({
        portalUserId: monitorUserId,
        auth: { userId: 123, accessToken: 'local-fixture' },
    });
    mocks.credential.mockResolvedValue({ key: 'sk-synthetic', newapiUserId: 123, newapiTokenId: 456 });
    mocks.findCleanup.mockResolvedValue([]);
    mocks.findRound.mockResolvedValue(null);
    mocks.createRound.mockResolvedValue(round);
    mocks.markCleanup.mockImplementation(async ({ data }) => ({ ...round, ...data }));
    mocks.refund.mockResolvedValue(null);
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
});

describe('model quality worker dispatch and reconciliation', () => {
    it('does not queue or send paid checks while disabled', async () => {
        vi.stubEnv('MODEL_QUALITY_ENABLED', 'false');
        await runModelQualityWorker();
        expect(mocks.enqueue).not.toHaveBeenCalled();
        expect(mocks.credential).not.toHaveBeenCalled();
        expect(mocks.probe).not.toHaveBeenCalled();
    });

    it('counts an unresolved reservation from an earlier window before sending a manual check', async () => {
        mocks.aggregate.mockResolvedValue({ _sum: { actual_cny: null, reservation_cny: new Prisma.Decimal(0.9) } });
        await runModelQualityWorker();
        expect(mocks.aggregate).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    OR: expect.arrayContaining([
                        {
                            billed_at: null,
                            reservation_cny: { gt: 0 },
                        },
                    ]),
                }),
            }),
        );
        expect(mocks.update).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: 'check-id', state: 'queued' },
                data: expect.objectContaining({ state: 'skipped', reason: '当日检测额度不足' }),
            }),
        );
        expect(mocks.probe).not.toHaveBeenCalled();
        expect(mocks.createRound).not.toHaveBeenCalled();
        expect(mocks.credential).not.toHaveBeenCalled();
    });

    it('records a single request, preserves its charge reservation, and never retries an interrupted response', async () => {
        mocks.probe.mockImplementation(async (_args, receipt) => {
            await receipt({ requestId: 'req-sample', proxyRetried: false });
            return { state: 'incomplete', responseId: 'resp-sample', reason: 'stream_interrupted' };
        });
        await runModelQualityWorker();
        expect(mocks.probe).toHaveBeenCalledTimes(1);
        expect(mocks.update).toHaveBeenCalledWith({
            where: { id: 'check-id', state: 'queued' },
            data: expect.objectContaining({
                state: 'running',
                reservation_cny: new Prisma.Decimal(0.2),
                newapi_user_id: 123,
                newapi_group: 'group-native',
            }),
        });
        expect(mocks.createRound).toHaveBeenCalledWith({
            data: expect.objectContaining({
                config_id: config.id,
                scheduled_at: window,
                portal_user_id: monitorUserId,
                newapi_user_id: 123,
                quota: cnyToQuota(0.4),
                token_name: expect.stringMatching(/^quality-round-[a-f0-9]{32}$/),
                expires_at: round.expires_at,
            }),
        });
        expect(mocks.credential).toHaveBeenCalledWith(round, round.quota);
        expect(mocks.update).toHaveBeenCalledWith({
            where: { id: 'check-id', state: 'running', started_at: now },
            data: { newapi_token_id: 456 },
        });
        expect(mocks.update).toHaveBeenCalledWith({
            where: { id: 'check-id', state: 'running', started_at: now },
            data: { request_id: 'req-sample', proxy_retried: false },
        });
        expect(mocks.update).toHaveBeenCalledWith({
            where: { id: 'check-id', state: 'running', started_at: now },
            data: {
                state: 'incomplete',
                reason: '事件流在结束前中断',
                response_id: 'resp-sample',
                finished_at: now,
                duration_ms: 0,
            },
        });
    });

    it('reuses the first lease and quota for a second check in the round', async () => {
        const existing = { ...round, newapi_token_id: 456, quota: round.quota / 2 };
        mocks.findRound.mockResolvedValue(existing);
        mocks.probe.mockResolvedValue({ state: 'incomplete', responseId: null, reason: 'request_interrupted' });
        await runModelQualityWorker();
        expect(mocks.createRound).not.toHaveBeenCalled();
        expect(mocks.credential).toHaveBeenCalledWith(existing, existing.quota);
    });

    it('releases the reserve when key creation fails before dispatch', async () => {
        mocks.credential.mockResolvedValue(null);
        await runModelQualityWorker();
        expect(mocks.probe).not.toHaveBeenCalled();
        expect(mocks.update).toHaveBeenCalledWith({
            where: { id: 'check-id', state: 'running', started_at: now },
            data: expect.objectContaining({ state: 'incomplete', reason: '临时 Key 未就绪', reservation_cny: 0 }),
        });
    });

    it('retires round keys even when scheduling is disabled or billing remains unresolved', async () => {
        vi.stubEnv('MODEL_QUALITY_ENABLED', 'false');
        mocks.findCleanup.mockResolvedValue([round]);
        mocks.findRound.mockResolvedValue(round);
        await runModelQualityWorker();
        expect(mocks.markCleanup).toHaveBeenCalledWith({ where: { id: round.id }, data: { last_cleanup_at: now } });
        expect(mocks.deleteCredential).toHaveBeenCalledWith({ ...round, last_cleanup_at: now });
        expect(mocks.credential).not.toHaveBeenCalled();
    });

    it('preserves a round key through live checks and the refund grace period', async () => {
        vi.stubEnv('MODEL_QUALITY_ENABLED', 'false');
        mocks.findCleanup.mockResolvedValue([round]);
        mocks.findRound.mockResolvedValue(round);
        mocks.find.mockResolvedValue({ id: 'active-check' });
        await runModelQualityWorker();
        expect(mocks.find).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    OR: [
                        { state: { in: ['queued', 'running'] } },
                        { finished_at: { gte: new Date(now.getTime() - 60_000) }, started_at: { not: null } },
                    ],
                }),
            }),
        );
        expect(mocks.markCleanup).not.toHaveBeenCalled();
        expect(mocks.deleteCredential).not.toHaveBeenCalled();
    });

    it('keeps the funds reserved if the log candidate belongs to another group, token, or request', async () => {
        mocks.find.mockResolvedValue(null);
        mocks.pending.mockResolvedValue([prior]);
        mocks.logs.mockResolvedValue({
            items: [
                { id: 1, user_id: 123, token_id: 456, group: 'other', request_id: 'req-good', type: 2, quota: 2500 },
                {
                    id: 2,
                    user_id: 123,
                    token_id: 789,
                    group: 'group-native',
                    request_id: 'req-good',
                    type: 2,
                    quota: 1500,
                },
                {
                    id: 3,
                    user_id: 123,
                    token_id: 456,
                    group: 'group-native',
                    request_id: 'req-bad',
                    type: 2,
                    quota: 9700,
                },
            ],
        });
        await runModelQualityWorker();
        expect(mocks.update).toHaveBeenCalledWith({
            where: { id: 'pending-id', billed_at: null, last_reconcile_at: null },
            data: { last_reconcile_at: now },
        });
        expect(mocks.update).not.toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ billed_at: expect.any(Date) }),
            }),
        );
        expect(mocks.probe).not.toHaveBeenCalled();
    });
});
