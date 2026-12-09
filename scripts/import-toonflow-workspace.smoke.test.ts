import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, copyFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLATFORM_TENANT_ID } from '../src/lib/admin/tenant-scope';
import { importLegacyStudioWorkspace } from './import-toonflow-workspace';

const dburl = process.env.TOONFLOW_REGISTRY_TEST_DATABASE_URL;
const archiveSource = process.env.TOONFLOW_REGISTRY_TEST_ARCHIVE;
const account = '62789ed9-fcce-45b4-a30b-4c88c29b4d5c';
const otherAccount = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const nodeId = '11111111-2222-4333-8444-555555555555';
const tenantId = 'aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff';
const instanceKey = 'u' + account.replaceAll('-', '');
const legacy = {
    accounts: account,
    portalOrigin: 'https://llmroute.club',
    baseDomain: 'studio.llmroute.club',
};
const submissionId = 'e32ea3f4-63c3-4c24-9344-9179280c215e';
let client: PrismaClient;
let stage: string;
let archive: string;
let digest: string;

describe.skipIf(!dburl || !archiveSource)('legacy Studio registry on an isolated PostgreSQL schema clone', () => {
    beforeAll(async () => {
        const url = new URL(dburl!);
        if (url.hostname !== '127.0.0.1' || url.pathname !== '/toonflow_registry_test') {
            throw new Error('Expected the dedicated local schema clone database');
        }
        stage = await mkdtemp(path.join(tmpdir(), 'studio-registry-import-'));
        archive = path.join(stage, 'pilot-data.tar.gz');
        await copyFile(archiveSource!, archive);
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(archive)) hash.update(chunk);
        digest = hash.digest('hex');
        client = new PrismaClient({ adapter: new PrismaPg({ connectionString: dburl! }) });
        const existing = await client.user.findMany({ select: { id: true } });
        if (existing.length !== 0) throw new Error('Expected an empty schema-only clone');
        const originalTenant = await client.tenant.findUnique({ where: { id: PLATFORM_TENANT_ID } });
        expect(originalTenant?.toonflow_enabled).toBe(false); // explicit pre-migration setting preserved
        const tenant = await client.tenant.create({ data: { id: tenantId, slug: 'fixture', brand_name: 'Fixture' } });
        expect(tenant.toonflow_enabled).toBe(true); // new tenant default
        await client.user.createMany({
            data: [
                { id: account, email: 'pilot@fixture.test', tenant_id: PLATFORM_TENANT_ID },
                { id: otherAccount, email: 'other@fixture.test', tenant_id: tenantId },
            ],
        });
        await client.toonflowWorkerNode.create({
            data: {
                id: nodeId,
                name: 'fixture',
                private_origin: 'https://worker.test',
                credential_hash: '1'.repeat(64),
                image_revision: '2'.repeat(40),
                cpu_millis: 8000,
                memory_bytes: 8000000000n,
                disk_bytes: 20000000000n,
                max_running: 2,
            },
        });
        await client.toonflowModelTask.create({
            data: {
                kind: 'image',
                task_id: 'legacy-task',
                user_id: account,
                tenant_id: PLATFORM_TENANT_ID,
                group: 'fixture-group',
            },
        });
        await client.toonflowModelSubmission.create({
            data: {
                id: submissionId,
                user_id: account,
                tenant_id: PLATFORM_TENANT_ID,
                kind: 'image',
                group: 'fixture-group',
                task_id: 'legacy-task',
            },
        });
        await client.toonflowGrant.create({
            data: {
                portal_session_hash: '3'.repeat(64),
                user_id: account,
                tenant_id: PLATFORM_TENANT_ID,
                token_version: 0,
                portal_expires_at: new Date(Date.now() + 60000),
            },
        });
    });

    afterAll(async () => {
        if (client) await client.$disconnect();
        if (stage) await rm(stage, { recursive: true, force: true });
    });

    function manifest() {
        return {
            tenant_id: PLATFORM_TENANT_ID,
            user_id: account,
            node_id: nodeId,
            host: 'studio-' + instanceKey + '.llmroute.club',
            instance_key: instanceKey,
            state: 'stopped',
            storage_quota_bytes: '4294967296',
            storage_used_bytes: '35000000',
            cpu_millis: 2000,
            memory_bytes: '2147483648',
            backup_sha256: digest,
            tasks: [{ kind: 'image', task_id: 'legacy-task', group: 'fixture-group' }],
        };
    }

    it('validates the copied backup and registers only once, preserving grants and tasks', async () => {
        expect(await importLegacyStudioWorkspace(client, manifest(), archive, legacy)).toEqual({
            state: 'verified',
            workspaceId: null,
        });
        expect(await client.toonflowWorkspace.count()).toBe(0);
        const first = await importLegacyStudioWorkspace(client, manifest(), archive, legacy, true);
        const second = await importLegacyStudioWorkspace(client, manifest(), archive, legacy, true);
        expect(first.state).toBe('registered');
        expect(second).toEqual({ state: 'already_registered', workspaceId: first.workspaceId });
        expect(await client.toonflowWorkspace.count()).toBe(1);
        expect(await client.toonflowGrant.count()).toBe(1);
        expect(await client.toonflowModelTask.count()).toBe(1);
        expect(await client.toonflowModelSubmission.findFirstOrThrow()).toMatchObject({
            workspace_id: first.workspaceId,
            kind: 'image',
            task_id: 'legacy-task',
        });
        expect(await client.toonflowModelTask.findFirstOrThrow()).toMatchObject({
            workspace_id: first.workspaceId,
            group: 'fixture-group',
            user_id: account,
            tenant_id: PLATFORM_TENANT_ID,
        });
        expect(await client.toonflowWorkspace.findUniqueOrThrow({ where: { id: first.workspaceId! } })).toMatchObject({
            tenant_id: PLATFORM_TENANT_ID,
            user_id: account,
            state: 'stopped',
            legacy_import_sha256: digest,
        });
    });

    it('rejects tampered backups and another account identity', async () => {
        const tampered = path.join(stage, 'tampered.tar.gz');
        await writeFile(tampered, 'invalid data');
        await expect(importLegacyStudioWorkspace(client, manifest(), tampered, legacy, true)).rejects.toThrow(
            'digest mismatch',
        );
        await expect(
            importLegacyStudioWorkspace(client, { ...manifest(), user_id: otherAccount }, archive, legacy, true),
        ).rejects.toThrow('legacy allowlist');
        expect(await client.toonflowWorkspace.count()).toBe(1);
    });

    it('enforces database ownership, unique bindings, lifecycle and node-resource invariants', async () => {
        const existing = await client.toonflowWorkspace.findFirstOrThrow();
        const original = await client.toonflowModelSubmission.findFirstOrThrow();
        expect(await client.toonflowModelSubmission.createMany({ data: original, skipDuplicates: true })).toEqual({
            count: 0,
        });
        await expect(
            client.toonflowModelSubmission.create({
                data: { ...original, user_id: otherAccount, tenant_id: tenantId },
            }),
        ).rejects.toThrow();
        await expect(
            client.toonflowModelTask.create({
                data: {
                    kind: 'image',
                    task_id: 'wrong-owner',
                    user_id: otherAccount,
                    tenant_id: tenantId,
                    group: 'fixture-group',
                    workspace_id: existing.id,
                },
            }),
        ).rejects.toThrow();
        const data = {
            tenant_id: tenantId,
            user_id: otherAccount,
            host: 'studio-waaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.llmroute.club',
            instance_key: 'waaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            node_id: nodeId,
            state: 'stopped',
            storage_quota_bytes: 100n,
            cpu_millis: 1000,
            memory_bytes: 100n,
        };
        await expect(client.toonflowWorkspace.create({ data: { ...data, user_id: account } })).rejects.toThrow();
        await expect(
            client.toonflowWorkspace.create({ data: { ...data, tenant_id: PLATFORM_TENANT_ID, user_id: account } }),
        ).rejects.toThrow();
        await expect(client.toonflowWorkspace.create({ data: { ...data, node_id: null } })).rejects.toThrow();
        await expect(
            client.toonflowWorkspace.create({ data: { ...data, node_id: 'aaaaaaaa-bbbb-4ccc-8ddd-123456789abc' } }),
        ).rejects.toThrow();
        await expect(client.toonflowWorkspace.create({ data: { ...data, state: 'impossible' } })).rejects.toThrow();
        await expect(
            client.toonflowWorkspace.update({ where: { id: existing.id }, data: { active_tasks: -1 } }),
        ).rejects.toThrow();
        await expect(
            client.toonflowWorkerNode.update({ where: { id: nodeId }, data: { available_cpu_millis: 8001 } }),
        ).rejects.toThrow();
        await expect(
            client.toonflowWorkspaceOperation.create({
                data: {
                    workspace_id: existing.id,
                    node_id: nodeId,
                    kind: 'start',
                    generation: 1,
                    state: 'claimed',
                },
            }),
        ).rejects.toThrow();
        await client.toonflowWorkspaceOperation.create({
            data: {
                workspace_id: existing.id,
                node_id: nodeId,
                kind: 'start',
                generation: 1,
            },
        });
        await expect(
            client.toonflowWorkspaceOperation.create({
                data: {
                    workspace_id: existing.id,
                    node_id: nodeId,
                    kind: 'start',
                    generation: 1,
                },
            }),
        ).rejects.toThrow();
        expect(await client.toonflowWorkspace.count()).toBe(1);
    });
});
