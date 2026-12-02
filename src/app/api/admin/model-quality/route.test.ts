import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    resolveAdmin: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    findGroups: vi.fn(),
    findSystemConfig: vi.fn(),
    upsertSystemConfig: vi.fn(),
    listTargets: vi.fn(),
    listAccounts: vi.fn(),
    upsert: vi.fn(),
    loadAccount: vi.fn(),
    readSettings: vi.fn(),
    saveSettings: vi.fn(),
    identity: vi.fn(),
    findTarget: vi.fn(),
    enqueue: vi.fn(),
    dispatch: vi.fn(),
    after: vi.fn<(callback: () => Promise<void>) => void>(),
}));

vi.mock('next/server', async (importOriginal) => ({
    ...(await importOriginal<typeof import('next/server')>()),
    after: mocks.after,
}));
vi.mock('@/lib/admin/auth', () => ({ resolveAdmin: mocks.resolveAdmin }));
vi.mock('@/lib/admin-auth', () => ({
    unauthorizedResponse: () => Response.json({ error: 'unauthorized' }, { status: 401 }),
}));
vi.mock('@/lib/model-quality/settings', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/model-quality/settings')>()),
    readQualityMonitorSettings: mocks.readSettings,
    saveQualityMonitorSettings: mocks.saveSettings,
}));
vi.mock('@/lib/model-quality/targets', () => ({
    listQualityTargets: mocks.listTargets,
    listQualityMonitorAccounts: mocks.listAccounts,
    findQualityMonitorAccount: mocks.loadAccount,
    qualityTarget: mocks.findTarget,
}));
vi.mock('@/lib/newapi/client', () => ({ getTokenRevocationCustomerIdentity: mocks.identity }));
vi.mock('@/lib/model-quality/worker', () => ({
    enqueueManualQualityRound: mocks.enqueue,
    dispatchManualQualityRound: mocks.dispatch,
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        modelQualityConfig: { findUnique: mocks.findUnique, findMany: mocks.findMany, upsert: mocks.upsert },
        channelGroup: { findMany: mocks.findGroups },
        systemConfig: { findUnique: mocks.findSystemConfig, upsert: mocks.upsertSystemConfig },
    },
}));

import { GET, PATCH, POST, PUT } from './route';

const configId = '1e262570-2abf-4cf6-8d59-f7bb391efe6f';
const config = {
    groupId: '13a5be9f-a7fc-48fe-8f40-303802c8cbcc',
    modelId: 'afe2f51c-3673-4f66-9022-44a6fbe7cee4',
    enabled: true,
    intervalMinutes: 60,
};

function request(method: 'PUT' | 'POST' | 'PATCH', data: object) {
    return new NextRequest('https://portal.test/api/admin/model-quality', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('PORTAL_SCHEDULERS', undefined);
    vi.stubEnv('PORTAL_FLAVOR', undefined);
    mocks.resolveAdmin.mockResolvedValue({ role: 'superadmin' });
    mocks.readSettings.mockResolvedValue({ enabled: false, accountId: null });
    mocks.findUnique.mockResolvedValue(null);
    mocks.findMany.mockResolvedValue([]);
    mocks.findGroups.mockResolvedValue([]);
    mocks.findSystemConfig.mockResolvedValue(null);
    mocks.upsertSystemConfig.mockResolvedValue({});
    mocks.listTargets.mockResolvedValue([]);
    mocks.listAccounts.mockResolvedValue([]);
    mocks.findTarget.mockResolvedValue({ protocol: 'responses' });
    mocks.upsert.mockResolvedValue({ id: configId });
    mocks.loadAccount.mockResolvedValue(null);
    mocks.identity.mockResolvedValue({ id: 42, status: 1 });
    mocks.enqueue.mockResolvedValue(null);
    mocks.dispatch.mockResolvedValue(undefined);
});

afterEach(() => vi.unstubAllEnvs());

it('keeps the actual group name for an existing group whose saved check is now ineligible', async () => {
    mocks.findMany.mockResolvedValue([
        {
            id: configId,
            group_id: config.groupId,
            model_id: config.modelId,
            protocol: 'responses',
            enabled: true,
            interval_minutes: 60,
            checks: [],
        },
    ]);
    mocks.findGroups.mockResolvedValue([{ id: config.groupId, newapi_group: 'SD特惠', display_name: '按秒计费' }]);

    const result = await GET(new NextRequest('https://portal.test/api/admin/model-quality'));

    expect(await result.json()).toMatchObject({
        items: [{ groupId: config.groupId, newapiGroup: 'SD特惠', groupLabel: '按秒计费', eligible: false }],
    });
});

describe('saving model quality settings', () => {
    it('saves a scheduled configuration without a monitoring account while execution is paused', async () => {
        const response = await PUT(request('PUT', config));

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ id: configId });
        expect(mocks.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: {
                    group_id: config.groupId,
                    model_id: config.modelId,
                    protocol: 'responses',
                    interval_minutes: 60,
                    enabled: true,
                },
            }),
        );
        expect(mocks.loadAccount).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();

        const manualRun = await POST(request('POST', { configId }));
        expect(manualRun.status).toBe(409);
        expect(await manualRun.json()).toEqual({ error: 'quality_worker_disabled' });
        expect(mocks.enqueue).not.toHaveBeenCalled();
        expect(mocks.after).not.toHaveBeenCalled();
    });

    it('requires a working monitoring account when execution is enabled', async () => {
        mocks.readSettings.mockResolvedValue({ enabled: true, accountId: configId });

        const response = await PUT(request('PUT', config));

        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: 'quality_monitor_account_unavailable' });
        expect(mocks.loadAccount).toHaveBeenCalledOnce();
        expect(mocks.upsert).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();
    });
});

describe('starting a manual model quality round', () => {
    beforeEach(() => {
        mocks.readSettings.mockResolvedValue({ enabled: true, accountId: configId });
        mocks.findUnique.mockResolvedValue({
            id: configId,
            group_id: config.groupId,
            model_id: config.modelId,
            protocol: 'responses',
        });
        mocks.loadAccount.mockResolvedValue({ portalUserId: configId, auth: { userId: 42 } });
    });

    it('accepts a durable manual round and starts its dispatch after responding', async () => {
        const scheduledAt = new Date('2026-12-01T10:00:01.000Z');
        mocks.enqueue.mockResolvedValue(scheduledAt);

        const result = await POST(request('POST', { configId }));

        expect(result.status).toBe(202);
        expect(await result.json()).toEqual({ scheduledAt: scheduledAt.toISOString() });
        expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith(configId);
        expect(mocks.after).toHaveBeenCalledOnce();
        expect(mocks.dispatch).not.toHaveBeenCalled();

        await mocks.after.mock.calls[0][0]();

        expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(configId, scheduledAt);
    });

    it('rejects another manual request while a manual round is active', async () => {
        const result = await POST(request('POST', { configId }));

        expect(result.status).toBe(409);
        expect(await result.json()).toEqual({ error: 'quality_manual_in_progress' });
        expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith(configId);
        expect(mocks.after).not.toHaveBeenCalled();
        expect(mocks.dispatch).not.toHaveBeenCalled();
    });
});

describe('changing execution settings', () => {
    it('checks the account identity and saves the switch without queuing a round', async () => {
        const settings = { enabled: true, accountId: configId };
        const auth = { accessToken: 'synthetic-placeholder', userId: 42 };
        mocks.loadAccount.mockResolvedValue({ portalUserId: configId, auth });
        const result = await PATCH(request('PATCH', settings));

        expect(result.status).toBe(200);
        expect(mocks.identity).toHaveBeenCalledWith(auth);
        expect(mocks.saveSettings).toHaveBeenCalledWith(settings);
        expect(mocks.enqueue).not.toHaveBeenCalled();
    });

    it('allows pausing a previously selected account even when the account is unavailable', async () => {
        mocks.readSettings.mockResolvedValue({ enabled: true, accountId: configId });
        const settings = { enabled: false, accountId: configId };
        const result = await PATCH(request('PATCH', settings));

        expect(result.status).toBe(200);
        expect(mocks.loadAccount).not.toHaveBeenCalled();
        expect(mocks.saveSettings).toHaveBeenCalledWith(settings);
    });

    it('rejects enabling when the new-api identity does not match', async () => {
        mocks.loadAccount.mockResolvedValue({ portalUserId: configId, auth: { userId: 42 } });
        mocks.identity.mockResolvedValue({ id: 41, status: 1 });

        const result = await PATCH(request('PATCH', { enabled: true, accountId: configId }));
        expect(result.status).toBe(409);
        expect(await result.json()).toEqual({ error: 'quality_monitor_account_unavailable' });
        expect(mocks.saveSettings).not.toHaveBeenCalled();
    });

    it('rejects enabling on a deployment with schedulers off', async () => {
        vi.stubEnv('PORTAL_SCHEDULERS', 'off');

        const result = await PATCH(request('PATCH', { enabled: true, accountId: configId }));
        expect(result.status).toBe(409);
        expect(await result.json()).toEqual({ error: 'quality_worker_disabled' });
        expect(mocks.saveSettings).not.toHaveBeenCalled();
    });

    it('requires superadmin permission to change monitoring settings', async () => {
        mocks.resolveAdmin.mockResolvedValue(null);
        const result = await PATCH(request('PATCH', { enabled: false, accountId: null }));
        expect(result.status).toBe(401);
        expect(mocks.resolveAdmin).toHaveBeenCalledWith(expect.any(NextRequest), 'superadmin');
        expect(mocks.saveSettings).not.toHaveBeenCalled();
    });
});

describe('changing customer board visibility', () => {
    it('shows the board by default and reads a saved off value independently of execution', async () => {
        const request = new NextRequest('https://portal.test/api/admin/model-quality');
        mocks.readSettings.mockResolvedValue({ enabled: true, accountId: configId });

        expect(await (await GET(request)).json()).toMatchObject({ workerEnabled: true, publicVisible: true });

        mocks.findSystemConfig.mockResolvedValue({ value: 'false' });

        expect(await (await GET(request)).json()).toMatchObject({ workerEnabled: true, publicVisible: false });
    });

    it.each([false, true])('saves visibility %s without using the monitoring account or scheduler', async (visible) => {
        vi.stubEnv('PORTAL_SCHEDULERS', 'off');

        const result = await PATCH(request('PATCH', { publicVisible: visible }));

        expect(result.status).toBe(200);
        expect(await result.json()).toEqual({ success: true });
        expect(mocks.upsertSystemConfig).toHaveBeenCalledWith({
            where: { key: 'MODEL_QUALITY_PUBLIC_VISIBLE' },
            update: { value: String(visible), group: 'model-quality' },
            create: { key: 'MODEL_QUALITY_PUBLIC_VISIBLE', value: String(visible), group: 'model-quality' },
        });
        expect(mocks.readSettings).not.toHaveBeenCalled();
        expect(mocks.saveSettings).not.toHaveBeenCalled();
        expect(mocks.loadAccount).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();
    });

    it('requires superadmin permission to change visibility', async () => {
        mocks.resolveAdmin.mockResolvedValue(null);

        const result = await PATCH(request('PATCH', { publicVisible: false }));

        expect(result.status).toBe(401);
        expect(mocks.upsertSystemConfig).not.toHaveBeenCalled();
    });
});
