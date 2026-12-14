import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const databaseUrl = process.env.STUDIO_SCHEDULER_TEST_DATABASE_URL;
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
const tenant = randomUUID();
const gib = 1024n * 1024n * 1024n;
const revision = 'f'.repeat(40);
const auth = (node: { id: string; bearer: string }) => [node.id, node.bearer] as const;

describe.skipIf(!db)('studio scheduler against an isolated PostgreSQL schema', () => {
    let service: typeof import('./workspace-scheduler');
    let first: { id: string; bearer: string };
    let second: { id: string; bearer: string };
    let objectNode: { id: string; bearer: string };
    let userA: string;
    let userB: string;
    const fakeReport = {
        cpuMillis: 8_000,
        memoryBytes: 16n * gib,
        diskBytes: 30n * gib,
        imageRevision: revision,
        workspaces: [],
    };
    beforeAll(async () => {
        service = await import('./workspace-scheduler');
        await db!.tenant.create({
            data: {
                id: tenant,
                slug: `platform-test-${tenant.slice(0, 8)}`,
                brand_name: 'Platform Test',
                primary_domain: 'example.test',
                domains: ['example.test'],
                toonflow_enabled: true,
                toonflow_customer_enabled: true,
            },
        });
        userA = (await db!.user.create({ data: { email: randomUUID() + '@example.test', tenant_id: tenant } })).id;
        userB = (await db!.user.create({ data: { email: randomUUID() + '@example.test', tenant_id: tenant } })).id;
        await db!.toonflowResourcePolicy.create({
            data: {
                enabled: true,
                storage_quota_bytes: gib,
                cpu_millis: 500,
                memory_bytes: gib,
                max_running: 1,
                disk_reserve_bytes: gib,
                idle_timeout_seconds: 5,
                heartbeat_timeout_seconds: 30,
            },
        });
        const config = {
            imageRevision: revision,
            cpuMillis: 8000,
            memoryBytes: 16n * gib,
            diskBytes: 30n * gib,
            maxRunning: 8,
        };
        first = await service.registerWorkerNode({ ...config, name: 'first', privateOrigin: 'https://10.1.0.1' });
        second = await service.registerWorkerNode({ ...config, name: 'second', privateOrigin: 'https://10.1.0.2' });
        await service.pollWorkerNode(...auth(first), fakeReport);
        await service.pollWorkerNode(...auth(second), fakeReport);
    });
    afterAll(async () => {
        await db?.$disconnect();
    });

    it('authenticates fixtures, serializes concurrent allocation, reclaims idempotently, protects active work and staged migration', async () => {
        expect(await service.authenticateWorkerNode(first.id, second.bearer)).toBeNull();
        expect(await service.authenticateWorkerNode(first.id, first.bearer)).toMatchObject({ id: first.id });
        const repeated = await Promise.all(Array.from({ length: 8 }, () => service.ensureWorkspace(tenant, userA)));
        expect(new Set(repeated.map((row) => row.id)).size).toBe(1);
        expect(await db!.toonflowWorkspaceOperation.count()).toBe(1);
        const workspace = repeated[0];
        const node = workspace.node_id === first.id ? first : second;
        const other = node.id === first.id ? second : first;
        expect((await service.ensureWorkspace(tenant, userB)).state).toBe('waiting');
        const claim = (await service.pollWorkerNode(...auth(node), fakeReport)).operation!;
        expect(claim.kind).toBe('start');
        expect((await service.pollWorkerNode(...auth(other), fakeReport)).operation).toBeNull();
        await db!.toonflowWorkspaceOperation.update({
            where: { id: claim.id },
            data: { lease_until: new Date(Date.now() - 1000) },
        });
        const renewed = (await service.pollWorkerNode(...auth(node), fakeReport)).operation!;
        expect(renewed).toMatchObject({ id: claim.id, generation: claim.generation });
        await expect(
            service.completeWorkerOperation(...auth(node), {
                id: claim.id,
                generation: claim.generation,
                claimToken: claim.claimToken,
                outcome: 'succeeded',
            }),
        ).rejects.toThrow('stale_operation');
        await expect(
            service.completeWorkerOperation(...auth(other), {
                id: renewed.id,
                generation: renewed.generation,
                claimToken: renewed.claimToken,
                outcome: 'succeeded',
            }),
        ).rejects.toThrow('stale_operation');
        const success = {
            id: renewed.id,
            generation: renewed.generation,
            claimToken: renewed.claimToken,
            outcome: 'succeeded',
        } as const;
        await service.completeWorkerOperation(...auth(node), success);
        await service.completeWorkerOperation(...auth(node), success);
        expect((await service.getWorkspace(tenant, userA))?.state).toBe('ready');
        const workspaces = [
            {
                instanceKey: workspace.instance_key,
                generation: renewed.generation,
                state: 'ready' as const,
                storageUsedBytes: 100n,
                activeOperations: 0,
                activeTasks: 1,
            },
        ];
        await db!.toonflowWorkspace.update({
            where: { id: workspace.id },
            data: { last_activity_at: new Date(Date.now() - 60_000) },
        });
        expect((await service.pollWorkerNode(...auth(node), { ...fakeReport, workspaces })).operation).toBeNull();
        const activeId = await service.beginWorkspaceActivity(tenant, userA);
        await db!.toonflowWorkspace.update({
            where: { id: workspace.id },
            data: { last_activity_at: new Date(Date.now() - 60_000) },
        });
        expect(
            (
                await service.pollWorkerNode(...auth(node), {
                    ...fakeReport,
                    workspaces: [{ ...workspaces[0], activeTasks: 0 }],
                })
            ).operation,
        ).toBeNull();
        await service.endWorkspaceActivity(activeId);
        await db!.toonflowWorkspace.update({
            where: { id: workspace.id },
            data: { last_activity_at: new Date(Date.now() - 60_000) },
        });
        const stop = (
            await service.pollWorkerNode(...auth(node), {
                ...fakeReport,
                workspaces: [{ ...workspaces[0], activeTasks: 0 }],
            })
        ).operation!;
        expect(stop.kind).toBe('stop');
        await service.completeWorkerOperation(...auth(node), {
            id: stop.id,
            generation: stop.generation,
            claimToken: stop.claimToken,
            outcome: 'succeeded',
        });
        // User B remains queued after entitlement is paused.
        await db!.user.update({ where: { id: userB }, data: { toonflow_disabled: true } });
        await db!.toonflowWorkspace.update({
            where: { id: workspace.id },
            data: { runtime_active_operations: 0, runtime_active_tasks: 0 },
        });
        const backupWorkspace = await service.requestWorkspaceBackup(workspace.id);
        const backup = (await service.pollWorkerNode(...auth(node), fakeReport)).operation!;
        expect(backup.kind).toBe('backup');
        expect(backup.generation).toBe(backupWorkspace.generation);
        await service.completeWorkerOperation(...auth(node), {
            id: backup.id,
            generation: backup.generation,
            claimToken: backup.claimToken,
            outcome: 'succeeded',
            backupId: backup.id,
            backupSha256: 'a'.repeat(64),
        });
        await service.requestWorkspaceMigration(workspace.id, backup.id, other.id);
        const restore = (await service.pollWorkerNode(...auth(other), fakeReport)).operation!;
        expect(restore.kind).toBe('restore');
        expect((await service.getWorkspace(tenant, userA))?.node_id).toBe(node.id);
        await service.completeWorkerOperation(...auth(other), {
            id: restore.id,
            generation: restore.generation,
            claimToken: restore.claimToken,
            outcome: 'failed',
            errorCode: 'restore_checksum_mismatch',
        });
        expect((await service.ensureWorkspace(tenant, userA)).state).toBe('migrating');
        await service.requestWorkspaceMigration(workspace.id, backup.id, other.id);
        const retry = (await service.pollWorkerNode(...auth(other), fakeReport)).operation!;
        await service.completeWorkerOperation(...auth(other), {
            id: retry.id,
            generation: retry.generation,
            claimToken: retry.claimToken,
            outcome: 'succeeded',
        });
        expect((await service.getWorkspace(tenant, userA))?.node_id).toBe(other.id);
        expect((await service.getWorkspace(tenant, userA))?.state).toBe('stopped');
        await expect(service.ensureWorkspace(tenant, userB)).rejects.toThrow('invalid_identity');
    }, 30_000);

    it('reserves remote logical quotas after confirmed cache eviction and rehydrates only the pinned snapshot', async () => {
        const policy = (await db!.toonflowResourcePolicy.findUnique({ where: { id: 'global' } }))!;
        await service.setStudioResourcePolicy({
            enabled: true,
            storage_quota_bytes: gib,
            cpu_millis: policy.cpu_millis,
            memory_bytes: policy.memory_bytes,
            max_running: 3,
            disk_reserve_bytes: gib,
            idle_timeout_seconds: 5,
            heartbeat_timeout_seconds: 30,
            storage_mode: 'object',
            object_storage_budget_bytes: 2n * gib,
        });
        const remoteNode = await service.registerWorkerNode({
            name: 'object-node',
            privateOrigin: 'https://10.1.0.3',
            imageRevision: revision,
            cpuMillis: 8000,
            memoryBytes: 16n * gib,
            diskBytes: 2n * gib,
            maxRunning: 3,
            storageMode: 'object',
        });
        objectNode = remoteNode;
        const report = { ...fakeReport, storageMode: 'object' as const, diskBytes: 2n * gib };
        await expect(service.pollWorkerNode(...auth(remoteNode), fakeReport)).rejects.toThrow('storage_mode_mismatch');
        await service.pollWorkerNode(...auth(remoteNode), report);
        const users = await Promise.all(
            Array.from({ length: 3 }, () =>
                db!.user.create({
                    data: { email: randomUUID() + '@example.test', tenant_id: tenant },
                }),
            ),
        );
        const firstWorkspace = await service.ensureWorkspace(tenant, users[0].id);
        expect(firstWorkspace).toMatchObject({
            state: 'starting',
            node_id: remoteNode.id,
            storage_mode: 'object',
            cache_present: true,
        });
        const secondWorkspace = await service.ensureWorkspace(tenant, users[1].id);
        expect(secondWorkspace).toMatchObject({ state: 'waiting', node_id: null });
        const firstClaim = (await service.pollWorkerNode(...auth(remoteNode), report)).operation!;
        expect(firstClaim.payload).toMatchObject({ storageMode: 'object', allowInitialize: true });
        const complete = (
            claim: typeof firstClaim,
            data: Omit<Parameters<typeof service.completeWorkerOperation>[2], 'id' | 'generation' | 'claimToken'>,
        ) =>
            service.completeWorkerOperation(...auth(remoteNode), {
                id: claim.id,
                generation: claim.generation,
                claimToken: claim.claimToken,
                ...data,
            });
        await expect(complete(firstClaim, { outcome: 'succeeded' })).rejects.toThrow('invalid_object_storage_result');
        await complete(firstClaim, { outcome: 'succeeded', cachePresent: true, storageUsedBytes: 100n });

        const stopClaim = async (workspace: typeof firstWorkspace, generation: number) => {
            await db!.toonflowWorkspace.update({
                where: { id: workspace.id },
                data: { last_activity_at: new Date(Date.now() - 60_000) },
            });
            return (
                await service.pollWorkerNode(...auth(remoteNode), {
                    ...report,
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
                })
            ).operation!;
        };
        const stop = await stopClaim(firstWorkspace, firstClaim.generation);
        expect(stop.kind).toBe('stop');
        await expect(complete(stop, { outcome: 'succeeded', cachePresent: false })).rejects.toThrow(
            'invalid_object_storage_result',
        );
        const snapshot = 'b'.repeat(64);
        await complete(stop, {
            outcome: 'succeeded',
            cachePresent: false,
            objectSnapshot: snapshot,
            objectStoredBytes: 100n,
        });
        expect(await service.getWorkspace(tenant, users[0].id)).toMatchObject({
            state: 'stopped',
            node_id: remoteNode.id,
            cache_present: false,
            object_snapshot: snapshot,
            object_stored_bytes: 100n,
            storage_used_bytes: 100n,
            cache_used_bytes: 0n,
        });

        const claimSecond = (await service.pollWorkerNode(...auth(remoteNode), report)).operation!;
        expect(claimSecond.workspaceId).toBe(secondWorkspace.id);
        await complete(claimSecond, { outcome: 'succeeded', cachePresent: true, storageUsedBytes: 100n });
        const stopSecond = await stopClaim(secondWorkspace, claimSecond.generation);
        await complete(stopSecond, {
            outcome: 'succeeded',
            cachePresent: false,
            objectSnapshot: 'c'.repeat(64),
            objectStoredBytes: 100n,
        });
        expect(await service.ensureWorkspace(tenant, users[2].id)).toMatchObject({ state: 'waiting', node_id: null });

        // Released caches free node disk, never free the durable logical allocation.
        await expect(service.requestWorkspaceResize(firstWorkspace.id, 2n * gib)).rejects.toThrow(
            'object_storage_capacity',
        );
        await expect(
            service.setStudioResourcePolicy({ ...policy, storage_mode: 'local', object_storage_budget_bytes: gib }),
        ).rejects.toThrow('object_storage_capacity');
        const reopening = await service.ensureWorkspace(tenant, users[0].id);
        expect(reopening).toMatchObject({ state: 'starting', node_id: remoteNode.id, cache_present: true });
        const resume = (await service.pollWorkerNode(...auth(remoteNode), report)).operation!;
        expect(resume.workspaceId).toBe(firstWorkspace.id);
        expect(resume.payload).toMatchObject({ storageMode: 'object', objectSnapshot: snapshot });
        expect(resume.payload).not.toHaveProperty('allowInitialize');
        await expect(
            complete(resume, {
                outcome: 'succeeded',
                cachePresent: true,
                objectSnapshot: 'd'.repeat(64),
                objectStoredBytes: 100n,
            }),
        ).rejects.toThrow('object_snapshot_mismatch');
        await complete(resume, {
            outcome: 'succeeded',
            cachePresent: true,
            objectSnapshot: snapshot,
            objectStoredBytes: 100n,
            storageUsedBytes: 200n,
        });
        expect(await service.getWorkspace(tenant, users[0].id)).toMatchObject({
            state: 'ready',
            cache_used_bytes: 200n,
        });
        const failedStop = await stopClaim(firstWorkspace, resume.generation);
        expect(failedStop.kind).toBe('stop');
        const updatedSnapshot = 'e'.repeat(64);
        await complete(failedStop, {
            outcome: 'failed',
            errorCode: 'workspace_cache_busy',
            cachePresent: true,
            objectSnapshot: updatedSnapshot,
            objectStoredBytes: 300n,
        });
        expect(await service.getWorkspace(tenant, users[0].id)).toMatchObject({
            state: 'failed',
            cache_present: true,
            object_snapshot: updatedSnapshot,
            object_stored_bytes: 300n,
        });
        await service.ensureWorkspace(tenant, users[0].id);
        const retry = (await service.pollWorkerNode(...auth(remoteNode), report)).operation!;
        expect(retry.payload).toMatchObject({ objectSnapshot: updatedSnapshot });
        await complete(retry, {
            outcome: 'succeeded',
            cachePresent: true,
            objectSnapshot: updatedSnapshot,
            objectStoredBytes: 300n,
            storageUsedBytes: 300n,
        });
        await db!.toonflowWorkspace.update({
            where: { id: firstWorkspace.id },
            data: { last_activity_at: new Date(Date.now() - 60_000) },
        });
        const stopRetry = (
            await service.pollWorkerNode(...auth(remoteNode), {
                ...report,
                workspaces: [
                    {
                        instanceKey: firstWorkspace.instance_key,
                        generation: retry.generation,
                        state: 'ready',
                        storageUsedBytes: 300n,
                        cachePresent: true,
                        activeOperations: 0,
                        activeTasks: 0,
                    },
                ],
            })
        ).operation!;
        expect(stopRetry.kind).toBe('stop');
        await complete(stopRetry, {
            outcome: 'succeeded',
            cachePresent: false,
            objectSnapshot: updatedSnapshot,
            objectStoredBytes: 300n,
        });
        expect(await service.getWorkspace(tenant, users[0].id)).toMatchObject({
            state: 'stopped',
            cache_present: false,
        });
    }, 30_000);

    it('queues the fourth concurrent workspace when the three-instance limit is reached', async () => {
        const policy = (await db!.toonflowResourcePolicy.findUnique({ where: { id: 'global' } }))!;
        await service.setWorkerNodeState(first.id, 'disabled');
        await service.setWorkerNodeState(second.id, 'disabled');
        await service.setWorkerNodeState(objectNode.id, 'disabled');
        await service.setStudioResourcePolicy({
            enabled: true,
            storage_quota_bytes: gib,
            cpu_millis: 1500,
            memory_bytes: 2n * gib,
            max_running: 3,
            disk_reserve_bytes: 4n * gib,
            idle_timeout_seconds: 900,
            heartbeat_timeout_seconds: 60,
            storage_mode: 'local',
            object_storage_budget_bytes: policy.object_storage_budget_bytes,
        });
        const capacityNode = await service.registerWorkerNode({
            name: 'capacity-node',
            privateOrigin: 'https://10.1.0.4',
            imageRevision: revision,
            cpuMillis: 6000,
            memoryBytes: 7n * gib,
            diskBytes: 16n * gib,
            maxRunning: 3,
            storageMode: 'local',
        });
        await service.pollWorkerNode(...auth(capacityNode), {
            ...fakeReport,
            cpuMillis: 6000,
            memoryBytes: 7n * gib,
            diskBytes: 16n * gib,
        });

        const users = await Promise.all(
            Array.from({ length: 4 }, () =>
                db!.user.create({
                    data: { email: randomUUID() + '@example.test', tenant_id: tenant },
                }),
            ),
        );
        const workspaces = await Promise.all(users.map((user) => service.ensureWorkspace(tenant, user.id)));
        const starting = workspaces.filter((workspace) => workspace.state === 'starting');
        const waiting = workspaces.filter((workspace) => workspace.state === 'waiting');

        expect(starting).toHaveLength(3);
        expect(starting.every((workspace) => workspace.node_id === capacityNode.id)).toBe(true);
        expect(waiting).toHaveLength(1);
        expect(waiting[0].node_id).toBeNull();
    }, 30_000);

    it('assigns independent shared workspaces without container jobs and respects node health', async () => {
        const node = await service.registerWorkerNode({
            name: 'shared',
            privateOrigin: 'https://10.1.0.5',
            imageRevision: revision,
            cpuMillis: 2000,
            memoryBytes: 4n * gib,
            diskBytes: 16n * gib,
            maxRunning: 0,
            storageMode: 'object',
            sharedRuntime: true,
        });
        await db!.toonflowResourcePolicy.update({
            where: { id: 'global' },
            data: { storage_mode: 'object', object_storage_budget_bytes: 100n * gib },
        });
        const partner = await db!.tenant.create({
            data: {
                slug: `partner-${randomUUID()}`,
                brand_name: 'Partner',
                primary_domain: 'partner.test',
                domains: ['partner.test'],
                toonflow_enabled: true,
                toonflow_customer_enabled: true,
            },
        });
        const users = await Promise.all(
            [tenant, tenant, partner.id].map((tenant_id) =>
                db!.user.create({ data: { tenant_id, email: randomUUID() + '@example.test' } }),
            ),
        );
        vi.stubEnv('TOONFLOW_SHARED_NODE_ID', node.id);
        vi.stubEnv('TOONFLOW_WORKER_DATA_ORIGINS', 'https://10.1.0.5');
        try {
            const { getRoutableWorkspace } = await import('./workspace-access');
            const assign = (user: (typeof users)[number]) => service.ensureWorkspace(user.tenant_id!, user.id);
            expect((await assign(users[0])).state).toBe('waiting');
            await db!.toonflowWorkerNode.update({ where: { id: node.id }, data: { heartbeat_at: new Date() } });
            const workspaces = await Promise.all([...users, ...users].map(assign));
            expect(new Set(workspaces.map((row) => row.id)).size).toBe(3);
            for (const [i, workspace] of workspaces.entries()) {
                expect(workspace).toMatchObject({
                    state: 'ready',
                    shared_revision: 0,
                    node_id: node.id,
                    user_id: users[i % 3].id,
                    tenant_id: users[i % 3].tenant_id,
                    storage_quota_bytes: gib,
                });
            }
            const first = workspaces[0];
            expect(await getRoutableWorkspace(first.host)).toMatchObject({ id: first.id });
            await expect(service.ensureWorkspace(partner.id, users[0].id)).rejects.toThrow('invalid_identity');
            await expect(service.pollWorkerNode(...auth(node), fakeReport)).rejects.toThrow('shared_node');
            expect(await service.requestWorkspaceResize(first.id, 4n * gib)).toMatchObject({
                storage_quota_bytes: 4n * gib,
            });
            expect(await db!.toonflowWorkspaceOperation.count({ where: { node_id: node.id } })).toBe(0);
            await db!.toonflowWorkerNode.update({ where: { id: node.id }, data: { heartbeat_at: new Date(0) } });
            expect(await getRoutableWorkspace(first.host)).toBeNull();
            expect(await assign(users[0])).toMatchObject({ id: first.id, node_id: node.id, shared_revision: 0 });
            await service.setWorkerNodeState(node.id, 'draining');
            await db!.toonflowWorkerNode.update({ where: { id: node.id }, data: { heartbeat_at: new Date() } });
            await expect(service.setWorkerNodeState(node.id, 'disabled')).rejects.toThrow('node_has_active_workspaces');
            expect(await getRoutableWorkspace(first.host)).toMatchObject({ id: first.id });
            await db!.toonflowWorkerNode.update({ where: { id: node.id }, data: { heartbeat_at: new Date(0) } });
            await service.setWorkerNodeState(node.id, 'disabled');
            expect(await getRoutableWorkspace(first.host)).toBeNull();
        } finally {
            vi.unstubAllEnvs();
        }
    });
});
