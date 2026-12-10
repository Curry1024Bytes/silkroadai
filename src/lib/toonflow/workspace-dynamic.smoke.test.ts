import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import type { WorkspaceReport } from './workspace-scheduler';

// Supply a disposable, fully migrated PostgreSQL database.
const url = process.env.STUDIO_DYNAMIC_TEST_DATABASE_URL;
const db = url ? new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) }) : null;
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

describe.skipIf(!db)('dynamic workspace admission on PostgreSQL', () => {
    const tenant = randomUUID();
    const users = Array.from({ length: 7 }, () => randomUUID());
    const gib = 1024n * 1024n * 1024n;
    const revision = 'f'.repeat(40);
    const policy = {
        enabled: true,
        storage_quota_bytes: gib,
        cpu_millis: 1500,
        memory_bytes: 2n * gib,
        max_running: 0,
        disk_reserve_bytes: gib,
        idle_timeout_seconds: 3600,
        heartbeat_timeout_seconds: 30,
        storage_mode: 'object' as const,
        object_storage_budget_bytes: 20n * gib,
    };
    let service: typeof import('./workspace-scheduler');
    let node: { id: string; bearer: string };
    let fixtureReady = false;
    const ready: WorkspaceReport[] = [];
    const ensure = (index: number) => service.ensureWorkspace(tenant, users[index]);
    const poll = (cpuMillis = 2500, capacityMode: 'dynamic' | null = 'dynamic', diskBytes = 6n * gib) =>
        service.pollWorkerNode(node.id, node.bearer, {
            cpuMillis,
            ...(capacityMode ? { capacityMode } : {}),
            memoryBytes: 3n * gib,
            diskBytes,
            imageRevision: revision,
            storageMode: 'object',
            workspaces: ready,
        });
    type Operation = NonNullable<Awaited<ReturnType<typeof poll>>['operation']>;
    async function complete(op: Operation) {
        await service.completeWorkerOperation(node.id, node.bearer, {
            id: op.id,
            generation: op.generation,
            claimToken: op.claimToken,
            outcome: 'succeeded',
            storageUsedBytes: 100n,
            cachePresent: true,
        });
        ready.push({
            instanceKey: op.instanceKey,
            generation: op.generation,
            state: 'ready',
            storageUsedBytes: 100n,
            cachePresent: true,
            activeOperations: 0,
            activeTasks: 0,
        });
    }
    beforeAll(async () => {
        service = await import('./workspace-scheduler');
        expect(await db!.toonflowResourcePolicy.count()).toBe(0);
        expect(await db!.toonflowWorkspace.count()).toBe(0);
        expect(await db!.toonflowWorkerNode.count()).toBe(0);
        fixtureReady = true;
        await db!.tenant.create({
            data: {
                id: tenant,
                slug: 'dynamic-' + tenant.slice(0, 8),
                brand_name: 'Dynamic Test',
                primary_domain: 'example.test',
                domains: ['example.test'],
                toonflow_enabled: true,
                toonflow_customer_enabled: true,
            },
        });
        await db!.user.createMany({
            data: users.map((id) => ({ id, email: id + '@example.test', tenant_id: tenant })),
        });
        await service.setStudioResourcePolicy(policy);
        node = await service.registerWorkerNode({
            name: 'dynamic-fixture',
            privateOrigin: 'https://10.1.0.1',
            imageRevision: revision,
            cpuMillis: 3000,
            memoryBytes: 4n * gib,
            diskBytes: 6n * gib,
            maxRunning: 0,
            storageMode: 'object',
        });
    });
    afterAll(async () => {
        if (db && fixtureReady) {
            await db.toonflowWorkspaceOperation.deleteMany({ where: { workspace: { tenant_id: tenant } } });
            await db.toonflowWorkspace.deleteMany({ where: { tenant_id: tenant } });
            await db.toonflowWorkerNode.deleteMany({ where: { id: node?.id, name: 'dynamic-fixture' } });
            await db.user.deleteMany({ where: { tenant_id: tenant } });
            await db.tenant.deleteMany({ where: { id: tenant } });
            await db.toonflowResourcePolicy.deleteMany({ where: { id: 'global' } });
        }
        await db?.$disconnect();
    });
    it('uses live compute headroom, reserves pending starts and keeps disk and legacy caps', async () => {
        expect((await poll()).operation).toBeNull();
        const queuedFirst = await ensure(0);
        expect(queuedFirst.state).toBe('starting');
        // A prior worker reporting static reserves may not admit work into the
        // configured dynamic node during deployment.
        expect((await poll(2500, null)).operation).toBeNull();
        expect((await ensure(1)).state).toBe('waiting');
        // The unclaimed start is also held if measured demand increases.
        expect((await poll(100)).operation).toBeNull();
        const first = (await poll()).operation!;
        expect(first).toMatchObject({ kind: 'start', payload: { storageMode: 'object', allowInitialize: true } });
        expect(first.workspaceId).toBe(queuedFirst.id);
        expect((await ensure(1)).state).toBe('waiting');
        expect((await poll(100)).operation).toBeNull();
        // Re-deliver an expired claim even without startup headroom. The
        // previous worker might already have created the runtime.
        await db!.toonflowWorkspaceOperation.update({
            where: { id: first.id },
            data: { lease_until: new Date(Date.now() - 1) },
        });
        const recovered = (await poll(100)).operation!;
        expect(recovered.id).toBe(first.id);
        expect(recovered.claimToken).not.toBe(first.claimToken);

        // Host-side capacity can fall after dispatch. A capacity-only reject
        // keeps new storage resumable and retries once a fresh report permits it.
        await service.completeWorkerOperation(node.id, node.bearer, {
            id: first.id,
            generation: first.generation,
            claimToken: recovered.claimToken,
            outcome: 'failed',
            errorCode: 'compute_capacity',
            cachePresent: true,
        });
        expect((await service.getWorkspace(tenant, users[0]))?.state).toBe('waiting');
        const retry = (await poll()).operation!;
        expect(retry).toMatchObject({ workspaceId: first.workspaceId, payload: { allowInitialize: true } });
        await complete(retry);
        // A completion cannot release its reservation against the older sample.
        expect((await ensure(2)).state).toBe('waiting');

        const second = (await poll()).operation!;
        expect(second.workspaceId).toBe((await service.getWorkspace(tenant, users[1]))?.id);
        const pending = await Promise.all([ensure(3), ensure(4)]);
        expect(pending.every((workspace) => workspace.state === 'waiting')).toBe(true);
        await complete(second);
        for (let count = 2; count < 5; count++) {
            const op = (await poll()).operation!;
            expect(op.kind).toBe('start');
            await complete(op);
        }
        expect(ready).toHaveLength(5);
        expect(await db!.toonflowWorkspace.count({ where: { state: 'ready' } })).toBe(5);
        // Five 1 GiB quotas and the 1 GiB reserve reach the node storage cap.
        // CPU and memory remain available but the sixth workspace must wait.
        expect((await poll()).operation).toBeNull();
        expect((await ensure(5)).state).toBe('waiting');

        await db!.toonflowWorkerNode.update({
            where: { id: node.id },
            data: { disk_bytes: 20n * gib },
        });
        // A positive global limit keeps conservative legacy semantics.
        await service.setStudioResourcePolicy({ ...policy, max_running: 3 });
        expect((await poll(2500, 'dynamic', 20n * gib)).operation).toBeNull();
        expect((await ensure(6)).state).toBe('waiting');
        await service.setStudioResourcePolicy(policy);
        // A measured decrease blocks new starts, even with ample disk.
        expect((await poll(100, 'dynamic', 20n * gib)).operation).toBeNull();
        expect((await poll(2500, 'dynamic', 20n * gib)).operation?.kind).toBe('start');
    });
});
