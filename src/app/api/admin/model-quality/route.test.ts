import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    findUnique: vi.fn(),
    upsert: vi.fn(),
    loadAccount: vi.fn(),
    findTarget: vi.fn(),
    enqueue: vi.fn(),
}));

vi.mock('@/lib/admin/auth', () => ({ resolveAdmin: async () => ({ role: 'superadmin' }) }));
vi.mock('@/lib/model-quality/targets', () => ({
    listQualityTargets: vi.fn(),
    loadQualityMonitorAccount: mocks.loadAccount,
    qualityTarget: mocks.findTarget,
}));
vi.mock('@/lib/model-quality/worker', () => ({ enqueueQualityWindow: mocks.enqueue }));
vi.mock('@/lib/db', () => ({
    prisma: { modelQualityConfig: { findUnique: mocks.findUnique, upsert: mocks.upsert } },
}));

import { POST, PUT } from './route';

const configId = '1e262570-2abf-4cf6-8d59-f7bb391efe6f';
const config = {
    groupId: '13a5be9f-a7fc-48fe-8f40-303802c8cbcc',
    modelId: 'afe2f51c-3673-4f66-9022-44a6fbe7cee4',
    enabled: true,
    intervalMinutes: 60,
};

function request(method: 'PUT' | 'POST', data: object) {
    return new NextRequest('https://portal.test/api/admin/model-quality', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('MODEL_QUALITY_ENABLED', 'false');
    vi.stubEnv('MODEL_QUALITY_MONITOR_USER_ID', undefined);
    vi.stubEnv('PORTAL_SCHEDULERS', 'off');
    vi.stubEnv('PORTAL_FLAVOR', undefined);
    mocks.findUnique.mockResolvedValue(null);
    mocks.findTarget.mockResolvedValue({ protocol: 'responses' });
    mocks.upsert.mockResolvedValue({ id: configId });
    mocks.loadAccount.mockResolvedValue(null);
});

afterEach(() => vi.unstubAllEnvs());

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
    });

    it('requires a working monitoring account when execution is enabled', async () => {
        vi.stubEnv('MODEL_QUALITY_ENABLED', 'true');
        vi.stubEnv('MODEL_QUALITY_MONITOR_USER_ID', configId);
        vi.stubEnv('PORTAL_SCHEDULERS', undefined);

        const response = await PUT(request('PUT', config));

        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: 'quality_monitor_account_unavailable' });
        expect(mocks.loadAccount).toHaveBeenCalledOnce();
        expect(mocks.upsert).not.toHaveBeenCalled();
        expect(mocks.enqueue).not.toHaveBeenCalled();
    });
});
