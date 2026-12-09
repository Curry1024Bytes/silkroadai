import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { handleNodeControl } from './node-control';
import { pollWorkerNode, completeWorkerOperation, StudioSchedulerError } from './workspace-scheduler';

vi.mock('./workspace-scheduler', () => ({
    pollWorkerNode: vi.fn(),
    completeWorkerOperation: vi.fn(),
    StudioSchedulerError: class extends Error {
        constructor(
            public code: string,
            public status = 409,
        ) {
            super(code);
        }
    },
}));
const nodeId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const bearer = 'a'.repeat(43);
const poll = {
    cpuMillis: 1000,
    memoryBytes: '2147483648',
    diskBytes: '10737418240',
    imageRevision: 'f'.repeat(40),
    workspaces: [],
};
function post(body: unknown, auth?: string) {
    return new NextRequest('https://portal.test/api/internal/toonflow/node/' + nodeId + '/poll', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
        body: JSON.stringify(body),
    });
}
beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('TOONFLOW_SELF_SERVICE_ENABLED', 'true');
    vi.mocked(pollWorkerNode).mockResolvedValue({ operation: null });
    vi.mocked(completeWorkerOperation).mockResolvedValue({ accepted: true });
});
describe('worker control request contract', () => {
    it('rejects requests without a correctly formatted node credential', async () => {
        expect((await handleNodeControl(post(poll), nodeId, 'poll')).status).toBe(401);
        expect(pollWorkerNode).not.toHaveBeenCalled();
    });
    it('rejects extra fields, duplicate workspace reports, invalid capacity and unknown operations', async () => {
        const report = {
            instanceKey: 'w' + 'a'.repeat(32),
            generation: 1,
            state: 'ready',
            storageUsedBytes: '1',
            activeOperations: 0,
            activeTasks: 0,
        };
        for (const body of [
            { ...poll, target: 'unexpected' },
            { ...poll, workspaces: [report, report] },
            { ...poll, diskBytes: '-1' },
            { ...poll, cpuMillis: -1 },
        ]) {
            expect((await handleNodeControl(post(body, 'Bearer ' + bearer), nodeId, 'poll')).status).toBe(400);
        }
        expect(pollWorkerNode).not.toHaveBeenCalled();
    });
    it('normalizes only valid capacity and runtime activity values', async () => {
        expect((await handleNodeControl(post(poll, 'Bearer ' + bearer), nodeId, 'poll')).status).toBe(200);
        expect(pollWorkerNode).toHaveBeenCalledWith(nodeId, bearer, {
            ...poll,
            memoryBytes: 2147483648n,
            diskBytes: 10737418240n,
        });
    });
    it('preserves scheduler authentication and stale completion errors', async () => {
        vi.mocked(pollWorkerNode).mockRejectedValueOnce(new StudioSchedulerError('node_unauthorized', 401));
        expect((await handleNodeControl(post(poll, 'Bearer ' + bearer), nodeId, 'poll')).status).toBe(401);
        vi.mocked(completeWorkerOperation).mockRejectedValueOnce(new StudioSchedulerError('stale_operation'));
        const result = await handleNodeControl(
            post({ id: nodeId, generation: 1, claimToken: bearer, outcome: 'succeeded' }, 'Bearer ' + bearer),
            nodeId,
            'complete',
        );
        expect(result.status).toBe(409);
    });
});
