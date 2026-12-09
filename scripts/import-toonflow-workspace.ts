/** Register a stopped legacy Studio instance whose data has been copied to its
 * assigned node and verified against a trusted operator manifest. Run on the
 * administrative host, with an explicit DATABASE_URL and --apply to write.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { readFile, open } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { z } from 'zod';
import { PLATFORM_TENANT_ID } from '../src/lib/admin/tenant-scope';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const decimalBytes = z
    .string()
    .regex(/^(0|[1-9][0-9]{0,17})$/)
    .transform(BigInt);
const manifestSchema = z.strictObject({
    tenant_id: uuid,
    user_id: uuid,
    node_id: uuid,
    host: z.string().max(253),
    instance_key: z.string().regex(/^(u[0-9a-f]{32}|t[0-9a-f]{40})$/),
    state: z.literal('stopped'),
    storage_quota_bytes: decimalBytes,
    storage_used_bytes: decimalBytes,
    memory_bytes: decimalBytes,
    cpu_millis: z.number().int().positive().max(2147483647),
    backup_sha256: sha256,
    tasks: z.array(
        z.strictObject({
            kind: z.enum(['image', 'video']),
            task_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
            group: z.string().min(1),
        }),
    ),
});

interface LegacyConfig {
    accounts: string;
    portalOrigin: string;
    baseDomain: string;
}

class LegacyImportError extends Error {}

function verifyLegacyIdentity(manifest: z.output<typeof manifestSchema>, config: LegacyConfig) {
    const allowed = new Map<string, string>();
    for (const raw of config.accounts
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)) {
        const fields = raw.split(':');
        const [tenant, user] = fields.length === 1 ? [PLATFORM_TENANT_ID, fields[0]] : fields;
        uuid.parse(tenant);
        uuid.parse(user);
        if (fields.length > 2 || (allowed.has(user) && allowed.get(user) !== tenant))
            throw new LegacyImportError('Invalid legacy account mapping');
        allowed.set(user, tenant);
    }
    if (allowed.get(manifest.user_id) !== manifest.tenant_id)
        throw new LegacyImportError('Account is absent from the legacy allowlist');
    const legacyKey =
        manifest.tenant_id === PLATFORM_TENANT_ID
            ? 'u' + manifest.user_id.replaceAll('-', '')
            : 't' +
              createHash('sha256')
                  .update(manifest.tenant_id + ':' + manifest.user_id)
                  .digest('hex')
                  .slice(0, 40);
    const portal = new URL(config.portalOrigin);
    if (
        portal.origin !== config.portalOrigin ||
        portal.protocol !== 'https:' ||
        config.baseDomain !== 'studio.' + portal.hostname
    ) {
        throw new LegacyImportError('Legacy pilot origin configuration is invalid');
    }
    if (manifest.instance_key !== legacyKey || manifest.host !== 'studio-' + legacyKey + '.' + portal.hostname) {
        throw new LegacyImportError('Legacy instance host is not bound to the declared owner');
    }
}

async function archiveDigest(path: string) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const before = await file.stat();
        if (!before.isFile() || before.size === 0)
            throw new LegacyImportError('Expected a nonempty regular backup file');
        const digest = createHash('sha256');
        for await (const chunk of file.createReadStream({ autoClose: false })) digest.update(chunk);
        const after = await file.stat();
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
            throw new LegacyImportError('Backup changed during verification');
        }
        return digest.digest('hex');
    } finally {
        await file.close();
    }
}

export async function importLegacyStudioWorkspace(
    client: PrismaClient,
    rawManifest: unknown,
    archivePath: string,
    config: LegacyConfig,
    apply = false,
) {
    const manifest = manifestSchema.parse(rawManifest);
    verifyLegacyIdentity(manifest, config);
    if (
        manifest.storage_quota_bytes <= 0n ||
        manifest.memory_bytes <= 0n ||
        manifest.storage_used_bytes > manifest.storage_quota_bytes
    ) {
        throw new LegacyImportError('Invalid legacy resource allocation');
    }
    if ((await archiveDigest(archivePath)) !== manifest.backup_sha256)
        throw new LegacyImportError('Legacy backup digest mismatch');

    return client.$transaction(
        async (tx) => {
            // Serialize registry writes against normal workspace reservations when the policy exists.
            await tx.$queryRaw`SELECT id FROM toonflow_resource_policies WHERE id = 'global' FOR UPDATE`;
            const user = await tx.user.findUnique({ where: { id: manifest.user_id }, select: { tenant_id: true } });
            if (!user || (user.tenant_id ?? PLATFORM_TENANT_ID) !== manifest.tenant_id)
                throw new LegacyImportError('Workspace owner mismatch');
            const existing = await tx.toonflowWorkspace.findUnique({
                where: { tenant_id_user_id: { tenant_id: manifest.tenant_id, user_id: manifest.user_id } },
            });
            if (existing) {
                if (
                    existing.host !== manifest.host ||
                    existing.instance_key !== manifest.instance_key ||
                    existing.legacy_import_sha256 !== manifest.backup_sha256
                ) {
                    throw new LegacyImportError('Account already has a conflicting workspace');
                }
                return { state: 'already_registered' as const, workspaceId: existing.id };
            }
            const node = await tx.toonflowWorkerNode.findUnique({ where: { id: manifest.node_id } });
            if (
                !node ||
                manifest.cpu_millis > node.cpu_millis ||
                manifest.memory_bytes > node.memory_bytes ||
                manifest.storage_quota_bytes > node.disk_bytes
            ) {
                throw new LegacyImportError('Legacy workspace does not fit an assigned node');
            }
            const assigned = await tx.toonflowWorkspace.aggregate({
                where: { node_id: manifest.node_id },
                _sum: { storage_quota_bytes: true },
            });
            const policy = await tx.toonflowResourcePolicy.findUnique({
                where: { id: 'global' },
                select: { disk_reserve_bytes: true },
            });
            if (
                (assigned._sum.storage_quota_bytes ?? 0n) +
                    manifest.storage_quota_bytes +
                    (policy?.disk_reserve_bytes ?? 0n) >
                node.disk_bytes
            ) {
                throw new LegacyImportError('Legacy workspace exceeds assigned node capacity');
            }
            const conflict = await tx.toonflowWorkspace.findFirst({
                where: { OR: [{ host: manifest.host }, { instance_key: manifest.instance_key }] },
                select: { id: true },
            });
            if (conflict) throw new LegacyImportError('Legacy host or instance already registered');
            const taskRows = await tx.toonflowModelTask.findMany({
                where: { tenant_id: manifest.tenant_id, user_id: manifest.user_id },
                select: { kind: true, task_id: true, group: true },
            });
            const taskIdentity = (task: { kind: string; task_id: string; group: string }) =>
                JSON.stringify([task.kind, task.task_id, task.group]);
            const expected = manifest.tasks.map(taskIdentity).sort();
            const current = taskRows.map(taskIdentity).sort();
            if (JSON.stringify(expected) !== JSON.stringify(current))
                throw new LegacyImportError('Legacy task ownership manifest does not match Portal');
            if (!apply) return { state: 'verified' as const, workspaceId: null };

            const row = await tx.toonflowWorkspace.create({
                data: {
                    id: randomUUID(),
                    tenant_id: manifest.tenant_id,
                    user_id: manifest.user_id,
                    host: manifest.host,
                    instance_key: manifest.instance_key,
                    node_id: manifest.node_id,
                    state: manifest.state,
                    storage_quota_bytes: manifest.storage_quota_bytes,
                    storage_used_bytes: manifest.storage_used_bytes,
                    cpu_millis: manifest.cpu_millis,
                    memory_bytes: manifest.memory_bytes,
                    legacy_import_sha256: manifest.backup_sha256,
                    legacy_imported_at: new Date(),
                },
                select: { id: true },
            });
            await tx.toonflowModelTask.updateMany({
                where: { tenant_id: manifest.tenant_id, user_id: manifest.user_id, workspace_id: null },
                data: { workspace_id: row.id },
            });
            await tx.toonflowModelSubmission.updateMany({
                where: { tenant_id: manifest.tenant_id, user_id: manifest.user_id, workspace_id: null },
                data: { workspace_id: row.id },
            });
            return { state: 'registered' as const, workspaceId: row.id };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
}

async function main() {
    const [manifestPath, archivePath, ...flags] = process.argv.slice(2);
    if (!manifestPath || !archivePath || flags.some((flag) => flag !== '--apply') || flags.length > 1) {
        throw new LegacyImportError(
            'Usage: pnpm exec tsx scripts/import-toonflow-workspace.ts MANIFEST BACKUP [--apply]',
        );
    }
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) throw new LegacyImportError('An explicit DATABASE_URL is required');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    const config = {
        accounts: process.env.TOONFLOW_ACCOUNTS ?? '',
        portalOrigin: process.env.TOONFLOW_PORTAL_ORIGIN ?? '',
        baseDomain: process.env.TOONFLOW_BASE_DOMAIN ?? '',
    };
    const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    try {
        const result = await importLegacyStudioWorkspace(
            client,
            manifest,
            archivePath,
            config,
            flags.includes('--apply'),
        );
        console.log(JSON.stringify(result));
    } finally {
        await client.$disconnect();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error: unknown) => {
        // Avoid printing a database URL, raw environment, task results or credentials.
        console.error(
            error instanceof LegacyImportError
                ? error.message
                : error instanceof z.ZodError
                  ? 'Invalid import manifest'
                  : 'Workspace import failed',
        );
        process.exitCode = 1;
    });
}
