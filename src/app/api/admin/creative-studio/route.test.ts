import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, PATCH } from './route';

const mocks = vi.hoisted(() => ({
    auth: vi.fn(),
    policy: vi.fn(),
    upsert: vi.fn(),
    nodes: vi.fn(),
    users: vi.fn(),
    count: vi.fn(),
    updateAccount: vi.fn(),
    register: vi.fn(),
    resize: vi.fn(),
    convert: vi.fn(),
    objectStorage: vi.fn(),
    setState: vi.fn(),
}));
vi.mock('@/lib/admin/auth', () => ({ resolveAdmin: mocks.auth }));
vi.mock('@/lib/db', () => ({
    prisma: {
        toonflowResourcePolicy: { findUnique: mocks.policy, upsert: mocks.upsert },
        toonflowWorkerNode: { findMany: mocks.nodes },
        toonflowWorkspace: { aggregate: mocks.objectStorage },
        user: { findMany: mocks.users, count: mocks.count, updateMany: mocks.updateAccount },
    },
}));
vi.mock('@/lib/toonflow/workspace-scheduler', () => ({
    registerWorkerNode: mocks.register,
    requestWorkspaceResize: mocks.resize,
    convertWorkspaceStorage: mocks.convert,
    setStudioResourcePolicy: mocks.upsert,
    setWorkerNodeState: mocks.setState,
    StudioSchedulerError: class StudioSchedulerError extends Error {},
}));

const id = '11111111-2222-4333-8444-555555555555';
const policy = {
    action: 'policy',
    enabled: true,
    storage_quota_bytes: '4294967296',
    cpu_millis: 1000,
    memory_bytes: '2147483648',
    max_running: 4,
    disk_reserve_bytes: '0',
    idle_timeout_seconds: 300,
    heartbeat_timeout_seconds: 60,
};
const node = {
    action: 'register',
    name: 'worker',
    private_origin: 'https://worker.internal',
    image_revision: '1'.repeat(40),
    cpu_millis: 8000,
    memory_bytes: '8589934592',
    disk_bytes: '10000000000',
    max_running: 4,
};

function request(body?: object, origin = 'https://portal.test') {
    return new NextRequest('https://portal.test/api/admin/creative-studio', {
        method: body ? 'PATCH' : 'GET',
        headers: { host: 'portal.test', origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
        body: body ? JSON.stringify(body) : undefined,
    });
}

beforeEach(() => {
    vi.resetAllMocks();
    mocks.auth.mockResolvedValue({ role: 'superadmin' });
    mocks.policy.mockResolvedValue(null);
    mocks.nodes.mockResolvedValue([]);
    mocks.users.mockResolvedValue([]);
    mocks.count.mockResolvedValue(0);
    mocks.upsert.mockImplementation((input) => Promise.resolve(input));
    mocks.objectStorage.mockResolvedValue({ _sum: { storage_quota_bytes: 0n, object_stored_bytes: null } });
    mocks.updateAccount.mockResolvedValue({ count: 1 });
    mocks.setState.mockResolvedValue({ id, state: 'draining', credential_hash: 'sensitive' });
    mocks.resize.mockResolvedValue({ id, state: 'migrating' });
    mocks.convert.mockResolvedValue({ id, state: 'waiting', storage_mode: 'object' });
    mocks.register.mockResolvedValue({ id, bearer: 'registration-token' });
});

describe('superadmin creative studio management', () => {
    it('rejects unauthorized reads and cross-origin writes', async () => {
        mocks.auth.mockResolvedValue(null);
        expect((await GET(request())).status).toBe(401);
        expect((await PATCH(request(policy))).status).toBe(401);
        expect((await PATCH(request(policy, 'https://different.test'))).status).toBe(403);
        expect(mocks.auth).toHaveBeenCalledWith(expect.anything(), 'superadmin');
        expect(mocks.upsert).not.toHaveBeenCalled();
    });

    it('requires explicit valid policy settings and roundtrips exact byte quantities', async () => {
        expect((await PATCH(request({ ...policy, max_running: -1 }))).status).toBe(400);
        expect((await PATCH(request({ ...policy, max_running: 1.5 }))).status).toBe(400);
        expect((await PATCH(request({ ...policy, storage_quota_bytes: '0' }))).status).toBe(400);
        expect((await PATCH(request({ ...policy, memory_bytes: 2147483648 }))).status).toBe(400);
        const response = await PATCH(request(policy));
        expect(response.status).toBe(200);
        expect((await response.json()).policy).toMatchObject({ enabled: true, storage_quota_bytes: '4294967296' });
        expect(mocks.upsert).toHaveBeenCalledWith(
            expect.objectContaining({ storage_quota_bytes: 4294967296n, enabled: true }),
        );
        const dynamic = await PATCH(request({ ...policy, max_running: 0 }));
        expect(dynamic.status).toBe(200);
        expect((await dynamic.json()).policy.max_running).toBe(0);
        expect(mocks.upsert).toHaveBeenLastCalledWith(expect.objectContaining({ max_running: 0 }));
    });

    it('roundtrips object quota budgets, allocation totals and an explicit storage conversion', async () => {
        const remotePolicy = { ...policy, storage_mode: 'object', object_storage_budget_bytes: '10000000000' };
        const result = await PATCH(request(remotePolicy));
        expect(result.status).toBe(200);
        expect((await result.json()).policy).toMatchObject({
            storage_mode: 'object',
            object_storage_budget_bytes: '10000000000',
        });
        mocks.objectStorage.mockResolvedValue({
            _sum: { storage_quota_bytes: 4294967296n, object_stored_bytes: 100n },
        });
        expect((await (await GET(request())).json()).objectStorage).toEqual({
            reservedBytes: '4294967296',
            committedBytes: '100',
        });
        expect(await (await PATCH(request({ action: 'convert_storage', workspace_id: id }))).json()).toEqual({
            id,
            state: 'waiting',
            storage_mode: 'object',
        });
        expect(mocks.convert).toHaveBeenCalledWith(id);
    });

    it('reads narrow node data and supports account pause, node drain and quota increase', async () => {
        const read = await GET(request());
        expect(read.status).toBe(200);
        expect(read.headers.get('cache-control')).toBe('private, no-store');
        const fields = mocks.nodes.mock.calls[0][0].select;
        expect(fields).not.toHaveProperty('credential_hash');
        expect(fields).not.toHaveProperty('private_origin');
        expect((await PATCH(request({ action: 'account', user_id: id, disabled: true }))).status).toBe(200);
        expect(mocks.updateAccount).toHaveBeenCalledWith({ where: { id }, data: { toonflow_disabled: true } });
        expect(await (await PATCH(request({ action: 'node', node_id: id, state: 'draining' }))).json()).toEqual({
            id,
            state: 'draining',
        });
        expect(mocks.setState).toHaveBeenCalledWith(id, 'draining');
        expect((await PATCH(request({ action: 'resize', workspace_id: id, quota_bytes: '8589934592' }))).status).toBe(
            200,
        );
        expect(mocks.resize).toHaveBeenCalledWith(id, 8589934592n);
    });

    it('registers only an operator-approved managed origin and returns a credential once', async () => {
        vi.stubEnv('TOONFLOW_WORKER_DATA_ORIGINS', 'https://worker.internal');
        try {
            expect((await PATCH(request({ ...node, private_origin: 'https://unknown.test' }))).status).toBe(400);
            expect((await PATCH(request({ ...node, max_running: -1 }))).status).toBe(400);
            expect((await PATCH(request({ ...node, max_running: 1.5 }))).status).toBe(400);
            expect(mocks.register).not.toHaveBeenCalled();
            const response = await PATCH(request(node));
            expect(response.status).toBe(201);
            expect(await response.json()).toEqual({ registeredNode: { id, bearer: 'registration-token' } });
            expect(response.headers.get('cache-control')).toBe('private, no-store');
            expect(mocks.register).toHaveBeenCalledWith(
                expect.objectContaining({ privateOrigin: 'https://worker.internal' }),
            );
            const dynamic = await PATCH(request({ ...node, max_running: 0 }));
            expect(dynamic.status).toBe(201);
            expect(mocks.register).toHaveBeenLastCalledWith(expect.objectContaining({ maxRunning: 0 }));
        } finally {
            vi.unstubAllEnvs();
        }
    });
});
