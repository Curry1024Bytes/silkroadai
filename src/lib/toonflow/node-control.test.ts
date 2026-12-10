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
    it('accepts consistent object budget counters only from an object storage node', async () => {
        const objectBudget = {
            accountedBytes: '120',
            observedBytes: '100',
            pendingBytes: '20',
            inventoryBytes: '90',
            budgetBytes: '1000',
            warning: false,
            inventoryAt: '2026-12-09T10:00:00Z',
        };
        const objectPoll = { ...poll, storageMode: 'object', objectBudget };
        expect((await handleNodeControl(post(objectPoll, 'Bearer ' + bearer), nodeId, 'poll')).status).toBe(200);
        expect(pollWorkerNode).toHaveBeenCalledWith(nodeId, bearer, expect.objectContaining({ objectBudget }));
        vi.mocked(pollWorkerNode).mockClear();
        for (const invalid of [
            { ...objectPoll, storageMode: 'local' },
            { ...objectPoll, objectBudget: { ...objectBudget, accountedBytes: '119' } },
            { ...objectPoll, objectBudget: { ...objectBudget, budgetBytes: '0' } },
            { ...objectPoll, objectBudget: { ...objectBudget, pendingBytes: '-1' } },
        ]) {
            expect((await handleNodeControl(post(invalid, 'Bearer ' + bearer), nodeId, 'poll')).status).toBe(400);
        }
        expect(pollWorkerNode).not.toHaveBeenCalled();
    });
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
    it('distinguishes measured dynamic node capacity from legacy reports', async () => {
        const dynamic = { ...poll, capacityMode: 'dynamic' };
        expect((await handleNodeControl(post(dynamic, 'Bearer ' + bearer), nodeId, 'poll')).status).toBe(200);
        expect(pollWorkerNode).toHaveBeenCalledWith(
            nodeId,
            bearer,
            expect.objectContaining({ capacityMode: 'dynamic' }),
        );
        expect(
            (await handleNodeControl(post({ ...poll, capacityMode: 'unknown' }, 'Bearer ' + bearer), nodeId, 'poll'))
                .status,
        ).toBe(400);
    });
    it('parses object snapshot completion only with its logical byte count', async () => {
        const receipt = {
            id: nodeId,
            generation: 2,
            claimToken: bearer,
            outcome: 'succeeded',
            cachePresent: false,
            objectSnapshot: '1'.repeat(64),
            objectStoredBytes: '123',
        };
        const { objectStoredBytes, ...incomplete } = receipt;
        expect((await handleNodeControl(post(incomplete, 'Bearer ' + bearer), nodeId, 'complete')).status).toBe(400);
        expect(completeWorkerOperation).not.toHaveBeenCalled();
        expect((await handleNodeControl(post(receipt, 'Bearer ' + bearer), nodeId, 'complete')).status).toBe(200);
        expect(completeWorkerOperation).toHaveBeenCalledWith(nodeId, bearer, {
            ...receipt,
            objectStoredBytes: BigInt(objectStoredBytes),
        });
    });
    it('accepts a successful checkpoint only with a valid ID and digest together', async () => {
        const receipt = {
            id: nodeId,
            generation: 3,
            claimToken: bearer,
            outcome: 'succeeded',
            checkpointId: nodeId,
            checkpointSha256: '2'.repeat(64),
        };
        for (const invalid of [
            { ...receipt, checkpointId: undefined },
            { ...receipt, checkpointSha256: undefined },
            { ...receipt, checkpointSha256: 'bad' },
            { ...receipt, outcome: 'failed' },
        ]) {
            expect((await handleNodeControl(post(invalid, 'Bearer ' + bearer), nodeId, 'complete')).status).toBe(400);
        }
        expect(completeWorkerOperation).not.toHaveBeenCalled();
        expect((await handleNodeControl(post(receipt, 'Bearer ' + bearer), nodeId, 'complete')).status).toBe(200);
        expect(completeWorkerOperation).toHaveBeenCalledWith(nodeId, bearer, receipt);
    });
    it('accepts capture progress with only the operation identity', async () => {
        const progress = {
            id: nodeId,
            generation: 3,
            claimToken: bearer,
            outcome: 'captured',
        };
        for (const invalid of [
            { ...progress, checkpointId: nodeId, checkpointSha256: 'a'.repeat(64) },
            { ...progress, storageUsedBytes: '1' },
            { ...progress, cachePresent: true },
            { ...progress, errorCode: 'capture_failed' },
            { ...progress, backupId: nodeId },
        ]) {
            expect((await handleNodeControl(post(invalid, 'Bearer ' + bearer), nodeId, 'complete')).status).toBe(400);
        }
        expect(completeWorkerOperation).not.toHaveBeenCalled();
        expect((await handleNodeControl(post(progress, 'Bearer ' + bearer), nodeId, 'complete')).status).toBe(200);
        expect(completeWorkerOperation).toHaveBeenCalledWith(nodeId, bearer, progress);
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
