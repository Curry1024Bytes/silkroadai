import { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    update: vi.fn(),
    find: vi.fn(),
    findMany: vi.fn(),
    enqueue: vi.fn(),
    configs: vi.fn(),
    liveConfig: vi.fn(),
    lock: vi.fn(),
    prune: vi.fn(),
    refund: vi.fn(),
    probe: vi.fn(),
    logs: vi.fn(),
    target: vi.fn(),
    credential: vi.fn(),
    account: vi.fn(),
    settings: vi.fn(),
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
        findMany: mocks.findMany,
        createMany: mocks.enqueue,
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
vi.mock('./targets', () => ({ qualityTarget: mocks.target, findQualityMonitorAccount: mocks.account }));
vi.mock('./settings', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./settings')>()),
    readQualityMonitorSettings: mocks.settings,
}));
vi.mock('./temporary-key', () => ({
    getRoundCredential: mocks.credential,
    deleteRoundCredential: mocks.deleteCredential,
}));

import {
    dispatchManualQualityRound,
    enqueueManualQualityRound,
    enqueueQualityWindow,
    runModelQualityWorker,
} from './worker';
import { quotaToCny } from '@/lib/newapi/quota-units';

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
    interval_minutes: 60,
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
    quota: null,
    created_at: now,
    expires_at: new Date('2026-11-30T16:33:00Z'),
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
    reservation_cny: new Prisma.Decimal(0),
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
    mocks.settings.mockImplementation(async () => ({
        enabled: process.env.MODEL_QUALITY_ENABLED === 'true',
        accountId: monitorUserId,
    }));
    mocks.update.mockResolvedValue({ count: 1 });
    mocks.configs.mockResolvedValue([]);
    mocks.findMany.mockImplementation(async (args) => (args.where.scheduled_at?.lte ? [task] : []));
    mocks.find.mockResolvedValue(null);
    mocks.enqueue.mockResolvedValue({ count: 2 });
    mocks.liveConfig.mockResolvedValue(config);
    mocks.lock.mockImplementation(async (sql) =>
        sql[0].includes('FROM model_quality_round_keys lease') ? mocks.findCleanup() : [{ id: 'locked' }],
    );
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

    it('enqueues a separate manual round after an automatic round, even with the daily schedule paused', async () => {
        const late = new Date('2026-12-01T08:45:00Z');
        mocks.liveConfig.mockResolvedValue({ ...config, interval_minutes: 1440 });
        await expect(enqueueManualQualityRound(config.id, late)).resolves.toEqual(late);
        expect(mocks.find).toHaveBeenNthCalledWith(1, {
            where: { config_id: config.id, source: 'manual', state: { in: ['queued', 'running'] } },
            select: { id: true },
        });
        expect(mocks.enqueue).toHaveBeenCalledWith({
            data: ['reasoning', 'animation'].map((kind) => ({
                config_id: config.id,
                source: 'manual',
                scheduled_at: late,
                kind,
            })),
        });
        mocks.enqueue.mockClear();
        await expect(enqueueQualityWindow(config.id, late)).resolves.toBeNull();
        expect(mocks.enqueue).not.toHaveBeenCalled();
    });

    it('keeps a manual request at an automatic boundary in its own round and coalesces a second active request', async () => {
        const manualTime = new Date(window.getTime() + 1);
        await expect(enqueueManualQualityRound(config.id, window)).resolves.toEqual(manualTime);
        mocks.find.mockResolvedValueOnce({ id: 'manual-check-active' });
        await expect(enqueueManualQualityRound(config.id, window)).resolves.toBeNull();
        expect(mocks.enqueue).toHaveBeenCalledOnce();
    });

    it('runs a manual check immediately past an automatic boundary using its own round Key', async () => {
        const requestedAt = new Date('2026-11-30T16:59:58Z');
        const afterRollover = new Date('2026-11-30T17:00:02Z');
        vi.setSystemTime(afterRollover);
        mocks.find.mockResolvedValueOnce({ ...task, source: 'manual', scheduled_at: requestedAt });
        mocks.createRound.mockResolvedValue({ ...round, scheduled_at: requestedAt });
        mocks.probe.mockResolvedValue({ state: 'incomplete', responseId: null, reason: 'request_interrupted' });

        await dispatchManualQualityRound(config.id, requestedAt);

        expect(mocks.findRound).toHaveBeenCalledWith({
            where: { config_id_scheduled_at: { config_id: config.id, scheduled_at: requestedAt } },
        });
        expect(mocks.probe).toHaveBeenCalledOnce();
        expect(mocks.configs).not.toHaveBeenCalled();
    });

    it('prevents duplicate or earlier buckets after an interval edit', async () => {
        const late = new Date('2026-12-01T08:45:00Z');
        mocks.liveConfig.mockResolvedValue({ ...config, enabled: true, interval_minutes: 1440 });
        mocks.find.mockResolvedValue({ id: 'current-or-newer' });
        await expect(enqueueQualityWindow(config.id, late)).resolves.toBeNull();
        expect(mocks.find).toHaveBeenCalledWith({
            where: { config_id: config.id, source: 'automatic', scheduled_at: { gte: window } },
            select: { id: true },
        });
        expect(mocks.enqueue).not.toHaveBeenCalled();
    });

    it('automatically enqueues only configurations whose own interval advanced', async () => {
        const late = new Date('2026-12-01T00:34:00Z');
        vi.setSystemTime(late);
        const halfHour = { ...config, interval_minutes: 30, enabled: true };
        mocks.configs.mockResolvedValue([
            { ...halfHour, checks: [{ scheduled_at: new Date('2026-12-01T00:00:00Z') }] },
            { id: 'daily-config', interval_minutes: 1440, checks: [{ scheduled_at: window }] },
        ]);
        mocks.liveConfig.mockResolvedValue(halfHour);
        mocks.findMany.mockResolvedValue([]);
        await runModelQualityWorker();
        expect(mocks.configs).toHaveBeenCalledWith(
            expect.objectContaining({
                select: expect.objectContaining({
                    checks: expect.objectContaining({ where: { source: 'automatic' } }),
                }),
            }),
        );
        expect(mocks.enqueue).toHaveBeenCalledTimes(1);
        expect(mocks.enqueue).toHaveBeenCalledWith({
            data: ['reasoning', 'animation'].map((kind) => ({
                config_id: config.id,
                scheduled_at: new Date('2026-12-01T00:30:00Z'),
                kind,
            })),
            skipDuplicates: true,
        });
    });

    it('lets the remaining check in a started round finish only while its lease has enough time', async () => {
        const afterRollover = new Date('2026-11-30T17:02:00Z');
        vi.setSystemTime(afterRollover);
        const existing = { ...round, newapi_token_id: 456, expires_at: new Date('2026-11-30T17:16:00Z') };
        mocks.findRound.mockResolvedValue(existing);
        mocks.findMany.mockImplementation(async (args) => (args.where.scheduled_at ? [task] : []));
        mocks.probe.mockResolvedValue({ state: 'incomplete', responseId: null, reason: 'request_interrupted' });
        await runModelQualityWorker();
        expect(mocks.createRound).not.toHaveBeenCalled();
        expect(mocks.credential).toHaveBeenCalledWith(existing);
        expect(mocks.probe).toHaveBeenCalledTimes(1);
        expect(mocks.update).not.toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({ reason: '检测窗口已结束' }),
            }),
        );

        vi.setSystemTime(new Date('2026-11-30T17:06:00Z'));
        await runModelQualityWorker();
        expect(mocks.probe).toHaveBeenCalledTimes(1);
        expect(mocks.update).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: 'check-id', state: 'queued' },
                data: expect.objectContaining({ reason: '检测窗口已结束' }),
            }),
        );
    });

    it('records a single request without reserving a per-check budget and never retries an interrupted response', async () => {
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
                quota: null,
                created_at: now,
                token_name: expect.stringMatching(/^quality-round-[a-f0-9]{32}$/),
                expires_at: round.expires_at,
            }),
        });
        const running = mocks.update.mock.calls.find(([args]) => args.data.state === 'running');
        expect(running?.[0].data).not.toHaveProperty('reservation_cny');
        expect(mocks.credential).toHaveBeenCalledWith(round);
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

    it('reuses a finite legacy lease for a second check already in the same round', async () => {
        const existing = { ...round, newapi_token_id: 456, quota: 100_000 };
        mocks.findRound.mockResolvedValue(existing);
        mocks.probe.mockResolvedValue({ state: 'incomplete', responseId: null, reason: 'request_interrupted' });
        await runModelQualityWorker();
        expect(mocks.createRound).not.toHaveBeenCalled();
        expect(mocks.credential).toHaveBeenCalledWith(existing);
    });

    it('marks an unissued probe incomplete without sending it', async () => {
        mocks.credential.mockResolvedValue(null);
        await runModelQualityWorker();
        expect(mocks.probe).not.toHaveBeenCalled();
        expect(mocks.update).toHaveBeenCalledWith({
            where: { id: 'check-id', state: 'running', started_at: now },
            data: expect.objectContaining({ state: 'incomplete', reason: '临时 Key 未就绪' }),
        });
    });

    it('does not send a billable probe if execution is paused while preparing the key', async () => {
        mocks.credential.mockImplementation(async () => {
            mocks.settings.mockResolvedValue({ enabled: false, accountId: monitorUserId });
            return { key: 'sk-synthetic', newapiUserId: 123, newapiTokenId: 456 };
        });

        await runModelQualityWorker();

        expect(mocks.probe).not.toHaveBeenCalled();
        expect(mocks.update).toHaveBeenCalledWith({
            where: { id: 'check-id', state: 'running', started_at: now },
            data: { newapi_token_id: null },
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

    it('keeps billing unresolved if the log candidate belongs to another group, token, or request', async () => {
        mocks.find.mockResolvedValue(null);
        mocks.findMany.mockImplementation(async (args) => (args.where.billed_at === null ? [prior] : []));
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

    it('reconciles an issued zero-reserve check by exact account, token, group and request', async () => {
        mocks.findMany.mockImplementation(async (args) => (args.where.billed_at === null ? [prior] : []));
        mocks.logs.mockResolvedValue({
            items: [
                {
                    id: 1,
                    user_id: 123,
                    token_id: 456,
                    group: 'group-native',
                    request_id: 'req-good',
                    type: 2,
                    quota: 2500,
                },
            ],
        });
        await runModelQualityWorker();
        expect(mocks.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ billed_at: null, newapi_token_id: { not: null } }),
            }),
        );
        expect(mocks.update).toHaveBeenCalledWith({
            where: { id: prior.id, billed_at: null },
            data: {
                actual_cny: new Prisma.Decimal(quotaToCny(2500)).toDecimalPlaces(6, Prisma.Decimal.ROUND_UP),
                billed_at: now,
                reservation_cny: 0,
            },
        });
    });
});
