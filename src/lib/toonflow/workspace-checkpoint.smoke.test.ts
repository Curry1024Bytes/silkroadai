import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

// Supply a disposable, fully migrated PostgreSQL database.
const databaseUrl = process.env.STUDIO_CHECKPOINT_TEST_DATABASE_URL;
const db = databaseUrl ? new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) }) : null;
vi.mock('@/lib/db', () => ({
    get prisma() {
        return db;
    },
}));
vi.mock('./access', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./access')>()),
    getToonflowConfig: () => ({
        selfService: true,
        sameSiteWorkspace: true,
        baseDomain: 'studio.example.test',
        portalOrigin: 'https://example.test',
    }),
}));

describe.skipIf(!db)('live checkpoint scheduling on PostgreSQL', () => {
    const tenant = randomUUID();
    const user = randomUUID();
    const otherUser = randomUUID();
    const gib = 1024n * 1024n * 1024n;
    const previousSnapshot = 'a'.repeat(64);
    const revision = 'f'.repeat(40);
    const nodeReport = {
        cpuMillis: 8_000,
        memoryBytes: 16n * gib,
        diskBytes: 30n * gib,
        imageRevision: revision,
        storageMode: 'object' as const,
    };
    let service: typeof import('./workspace-scheduler');
    let node: { id: string; bearer: string };
    let workspace: { id: string; instance_key: string };
    let fixtureReady = false;
    const request = (id: string) => service.requestWorkspaceCheckpoint(tenant, user, id);
    const status = (id: string) => service.getWorkspaceCheckpoint(tenant, user, id);
    const poll = (generation: number) =>
        service.pollWorkerNode(node.id, node.bearer, {
            ...nodeReport,
            workspaces: [
                {
                    instanceKey: workspace.instance_key,
                    generation,
                    state: 'ready',
                    storageUsedBytes: 100n,
                    cachePresent: true,
                    activeOperations: 0,
                    activeTasks: 0,
                },
            ],
        });
    beforeAll(async () => {
        vi.stubEnv('TOONFLOW_LIVE_CHECKPOINTS_ENABLED', 'true');
        service = await import('./workspace-scheduler');
        expect(await db!.toonflowResourcePolicy.count()).toBe(0);
        expect(await db!.toonflowWorkspace.count()).toBe(0);
        expect(await db!.toonflowWorkerNode.count()).toBe(0);
        fixtureReady = true;
        await db!.tenant.create({
            data: {
                id: tenant,
                slug: 'checkpoint-' + tenant.slice(0, 8),
                brand_name: 'Checkpoint Test',
                primary_domain: 'example.test',
                domains: ['example.test'],
                toonflow_enabled: true,
                toonflow_customer_enabled: true,
            },
        });
        await db!.user.createMany({
            data: [user, otherUser].map((id) => ({
                id,
                email: id + '@example.test',
                tenant_id: tenant,
            })),
        });
        await service.setStudioResourcePolicy({
            enabled: true,
            storage_quota_bytes: gib,
            cpu_millis: 500,
            memory_bytes: gib,
            max_running: 2,
            disk_reserve_bytes: gib,
            idle_timeout_seconds: 5,
            heartbeat_timeout_seconds: 30,
            storage_mode: 'object',
            object_storage_budget_bytes: 4n * gib,
        });
        node = await service.registerWorkerNode({
            name: 'checkpoint-fixture',
            privateOrigin: 'https://10.1.0.1',
            imageRevision: revision,
            cpuMillis: 8000,
            memoryBytes: 16n * gib,
            diskBytes: 30n * gib,
            maxRunning: 2,
            storageMode: 'object',
        });
        const id = randomUUID();
        workspace = await db!.toonflowWorkspace.create({
            data: {
                id,
                instance_key: 'w' + id.replaceAll('-', ''),
                host: 'studio-w' + id.replaceAll('-', '') + '.example.test',
                tenant_id: tenant,
                user_id: user,
                node_id: node.id,
                state: 'ready',
                storage_mode: 'object',
                generation: 1,
                storage_quota_bytes: gib,
                memory_bytes: gib,
                cpu_millis: 500,
                cache_present: true,
                cache_used_bytes: 100n,
                storage_used_bytes: 100n,
                object_snapshot: previousSnapshot,
                object_stored_bytes: 100n,
                last_activity_at: new Date(),
            },
        });
        await poll(1);
    });
    afterAll(async () => {
        vi.unstubAllEnvs();
        if (db && fixtureReady) {
            await db.toonflowWorkspaceOperation.deleteMany({
                where: { workspace_id: workspace?.id, workspace: { tenant_id: tenant } },
            });
            await db.toonflowWorkspace.deleteMany({ where: { tenant_id: tenant } });
            await db.toonflowWorkerNode.deleteMany({ where: { id: node?.id, name: 'checkpoint-fixture' } });
            await db.user.deleteMany({ where: { tenant_id: tenant } });
            await db.tenant.deleteMany({ where: { id: tenant } });
            await db.toonflowResourcePolicy.deleteMany({ where: { id: 'global' } });
        }
        await db?.$disconnect();
    });
    it('persists FIFO requests, keeps a current claim valid and preserves separate checkpoint receipts', async () => {
        expect(await service.getLatestWorkspaceCheckpoint(tenant, user)).toBeNull();
        const ids = [randomUUID(), randomUUID(), randomUUID()];
        expect(await Promise.all([request(ids[0]), request(ids[0])])).toEqual([
            { state: 'pending' },
            { state: 'pending' },
        ]);
        expect((await service.getWorkspace(tenant, user))?.generation).toBe(1);
        const first = (await poll(1)).operation!;
        expect(first).toMatchObject({ id: ids[0], generation: 2, kind: 'checkpoint', payload: {} });
        const capture = {
            id: first.id,
            generation: first.generation,
            claimToken: first.claimToken,
            outcome: 'captured' as const,
        };
        await expect(
            service.completeWorkerOperation(node.id, node.bearer, {
                ...capture,
                generation: first.generation + 1,
            }),
        ).rejects.toThrow('stale_operation');
        await service.completeWorkerOperation(node.id, node.bearer, capture);
        await service.completeWorkerOperation(node.id, node.bearer, capture);
        expect(await status(first.id)).toEqual({ state: 'pending', captured: true });
        expect(await request(first.id)).toEqual({ state: 'pending', captured: true });
        expect(await service.getLatestWorkspaceCheckpoint(tenant, user)).toEqual({
            requestId: first.id,
            state: 'pending',
            captured: true,
        });
        expect(await request(ids[1])).toEqual({ state: 'pending' });
        expect(await request(ids[2])).toEqual({ state: 'pending' });
        expect(await request(randomUUID())).toEqual({ state: 'unavailable' });
        expect(await service.getLatestWorkspaceCheckpoint(tenant, user)).toEqual({
            requestId: ids[2],
            state: 'pending',
        });
        expect(await service.getWorkspaceCheckpoint(tenant, otherUser, ids[0])).toEqual({ state: 'unavailable' });
        expect(await service.requestWorkspaceCheckpoint(tenant, otherUser, ids[0])).toEqual({ state: 'unavailable' });
        expect((await poll(2)).operation).toBeNull();
        await db!.toonflowWorkspaceOperation.update({
            where: { id: first.id },
            data: { lease_until: new Date(Date.now() - 1) },
        });
        const retry = (await poll(2)).operation!;
        expect(retry).toMatchObject({ id: first.id, generation: first.generation, payload: {} });
        await expect(service.completeWorkerOperation(node.id, node.bearer, capture)).rejects.toThrow('stale_operation');
        await service.completeWorkerOperation(node.id, node.bearer, { ...capture, claimToken: retry.claimToken });
        const finishFirst = {
            id: first.id,
            generation: first.generation,
            claimToken: retry.claimToken,
            outcome: 'succeeded' as const,
            checkpointId: first.id,
            checkpointSha256: 'b'.repeat(64),
        };
        await expect(
            service.completeWorkerOperation(node.id, node.bearer, {
                ...finishFirst,
                claimToken: first.claimToken,
            }),
        ).rejects.toThrow('stale_operation');
        await expect(
            service.completeWorkerOperation(node.id, node.bearer, {
                ...finishFirst,
                checkpointId: ids[1],
            }),
        ).rejects.toThrow('invalid_checkpoint_result');
        await service.completeWorkerOperation(node.id, node.bearer, finishFirst);
        expect(await status(ids[0])).toMatchObject({ state: 'succeeded', checkpointSha256: 'b'.repeat(64) });
        const second = (await poll(2)).operation!;
        expect(second).toMatchObject({ id: ids[1], generation: 3, kind: 'checkpoint' });
        await service.completeWorkerOperation(node.id, node.bearer, finishFirst);
        await service.completeWorkerOperation(node.id, node.bearer, { ...capture, claimToken: retry.claimToken });
        expect(await status(ids[0])).toMatchObject({ state: 'succeeded', checkpointSha256: 'b'.repeat(64) });
        await expect(
            service.completeWorkerOperation(node.id, node.bearer, {
                ...finishFirst,
                checkpointSha256: 'c'.repeat(64),
            }),
        ).rejects.toThrow('invalid_checkpoint_result');
        const secondCapture = {
            id: second.id,
            generation: second.generation,
            claimToken: second.claimToken,
            outcome: 'captured' as const,
        };
        await service.completeWorkerOperation(node.id, node.bearer, secondCapture);
        await service.completeWorkerOperation(node.id, node.bearer, {
            ...secondCapture,
            outcome: 'failed',
            errorCode: 'checkpoint_storage_failed',
        });
        expect(await status(ids[1])).toEqual({ state: 'failed', captured: true });
        // A queued checkpoint must wait until the first write succeeds or fails.
        // Entitlement is checked again at dispatch.
        await db!.user.update({ where: { id: user }, data: { toonflow_disabled: true } });
        expect((await poll(3)).operation).toBeNull();
        expect(await status(ids[2])).toEqual({ state: 'failed' });
        expect(await request(randomUUID())).toEqual({ state: 'unavailable' });
        await db!.user.update({ where: { id: user }, data: { toonflow_disabled: false } });
        const fourth = randomUUID();
        expect(await request(fourth)).toEqual({ state: 'pending' });
        const last = (await poll(3)).operation!;
        expect(last).toMatchObject({ id: fourth, generation: 5 });
        await service.completeWorkerOperation(node.id, node.bearer, {
            id: last.id,
            generation: last.generation,
            claimToken: last.claimToken,
            outcome: 'succeeded',
            checkpointId: last.id,
            checkpointSha256: 'd'.repeat(64),
        });
        expect(await service.getWorkspace(tenant, user)).toMatchObject({
            state: 'ready',
            generation: 5,
            cache_present: true,
            object_snapshot: previousSnapshot,
            object_stored_bytes: 100n,
            last_error_code: null,
        });
        expect(await service.getLatestWorkspaceCheckpoint(tenant, user)).toMatchObject({
            requestId: fourth,
            state: 'succeeded',
            checkpointSha256: 'd'.repeat(64),
        });
        vi.stubEnv('TOONFLOW_LIVE_CHECKPOINTS_ENABLED', 'false');
        expect(await request(randomUUID())).toEqual({ state: 'disabled' });
        expect(await request(fourth)).toMatchObject({ state: 'succeeded', checkpointSha256: 'd'.repeat(64) });
        await db!.toonflowWorkspace.update({
            where: { id: workspace.id },
            data: { last_activity_at: new Date(Date.now() - 60_000) },
        });
        const stop = (await poll(5)).operation!;
        expect(stop).toMatchObject({ kind: 'stop', generation: 6 });
        await expect(
            service.completeWorkerOperation(node.id, node.bearer, {
                id: stop.id,
                generation: stop.generation,
                claimToken: stop.claimToken,
                outcome: 'captured',
            }),
        ).rejects.toThrow('invalid_checkpoint_result');
    });
});
