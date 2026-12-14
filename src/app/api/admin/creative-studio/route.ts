import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { prisma } from '@/lib/db';
import {
    registerWorkerNode,
    requestWorkspaceResize,
    convertWorkspaceStorage,
    setStudioResourcePolicy,
    setWorkerNodeState,
    StudioSchedulerError,
} from '@/lib/toonflow/workspace-scheduler';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };
const positiveInteger = z.number().int().min(1).max(2147483647);
const runningLimit = z.number().int().min(0).max(2147483647);
const bytes = z
    .string()
    .regex(/^(0|[1-9][0-9]{0,17})$/)
    .transform(BigInt);
const positiveBytes = bytes.refine((value) => value > 0n);

const updateSchema = z.discriminatedUnion('action', [
    z.strictObject({
        action: z.literal('policy'),
        enabled: z.boolean(),
        storage_quota_bytes: positiveBytes,
        storage_mode: z.enum(['local', 'object']).optional(),
        object_storage_budget_bytes: bytes.optional(),
        cpu_millis: positiveInteger,
        memory_bytes: positiveBytes,
        max_running: runningLimit,
        disk_reserve_bytes: bytes,
        idle_timeout_seconds: positiveInteger,
        heartbeat_timeout_seconds: positiveInteger,
    }),
    z.strictObject({ action: z.literal('account'), user_id: z.guid(), disabled: z.boolean() }),
    z.strictObject({ action: z.literal('node'), node_id: z.guid(), state: z.enum(['active', 'draining', 'disabled']) }),
    z.strictObject({ action: z.literal('resize'), workspace_id: z.guid(), quota_bytes: positiveBytes }),
    z.strictObject({ action: z.literal('convert_storage'), workspace_id: z.guid() }),
    z.strictObject({
        action: z.literal('register'),
        name: z.string().trim().min(1).max(100),
        private_origin: z.string().max(253),
        image_revision: z.string().regex(/^[0-9a-f]{40}$/),
        cpu_millis: positiveInteger,
        memory_bytes: positiveBytes,
        disk_bytes: positiveBytes,
        storage_mode: z.enum(['local', 'object']).optional(),
        shared_runtime: z.boolean().optional(),
        max_running: runningLimit,
    }),
]);

function json(data: unknown, status = 200) {
    // Convert byte counters without truncating bigint values to a JavaScript number.
    return new NextResponse(
        JSON.stringify(data, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)),
        {
            status,
            headers: { ...headers, 'Content-Type': 'application/json' },
        },
    );
}

export async function GET(request: NextRequest) {
    if (!(await resolveAdmin(request, 'superadmin'))) return json({ error: 'unauthorized' }, 401);
    const parsedPage = z.coerce
        .number()
        .int()
        .min(1)
        .max(1000000)
        .safeParse(request.nextUrl.searchParams.get('page') ?? '1');
    const query = request.nextUrl.searchParams.get('q')?.trim() ?? '';
    if (!parsedPage.success || query.length > 100) return json({ error: 'invalid_input' }, 400);
    const page = parsedPage.data;
    const where = query ? { email: { contains: query, mode: 'insensitive' as const } } : {};
    const [policy, nodes, users, total, objectStorage] = await Promise.all([
        prisma.toonflowResourcePolicy.findUnique({ where: { id: 'global' } }),
        prisma.toonflowWorkerNode.findMany({
            orderBy: { name: 'asc' },
            select: {
                id: true,
                name: true,
                state: true,
                image_revision: true,
                shared_runtime: true,
                cpu_millis: true,
                memory_bytes: true,
                disk_bytes: true,
                storage_mode: true,
                max_running: true,
                available_cpu_millis: true,
                available_memory_bytes: true,
                available_disk_bytes: true,
                object_budget: true,
                heartbeat_at: true,
                _count: {
                    select: {
                        workspaces: {
                            where: { state: { in: ['starting', 'ready', 'stopping', 'migrating', 'failed'] } },
                        },
                    },
                },
            },
        }),
        prisma.user.findMany({
            where,
            skip: (page - 1) * 50,
            take: 50,
            orderBy: [{ created_at: 'desc' }, { id: 'asc' }],
            select: {
                id: true,
                email: true,
                status: true,
                role: true,
                tenant_id: true,
                toonflow_disabled: true,
                tenant: { select: { brand_name: true } },
                toonflow_workspaces: {
                    select: {
                        id: true,
                        tenant_id: true,
                        node_id: true,
                        state: true,
                        last_error_code: true,
                        storage_quota_bytes: true,
                        storage_used_bytes: true,
                        storage_mode: true,
                        cache_present: true,
                        shared_revision: true,
                        object_stored_bytes: true,
                        last_activity_at: true,
                    },
                },
            },
        }),
        prisma.user.count({ where }),
        prisma.toonflowWorkspace.aggregate({
            where: { storage_mode: 'object', node_id: { not: null } },
            _sum: { storage_quota_bytes: true, object_stored_bytes: true },
        }),
    ]);
    const accounts = users.map(({ toonflow_workspaces, ...user }) => ({
        ...user,
        workspace:
            toonflow_workspaces.find((workspace) => workspace.tenant_id === (user.tenant_id ?? PLATFORM_TENANT_ID)) ??
            null,
    }));
    return json({
        policy,
        nodes,
        accounts,
        total,
        page,
        objectStorage: {
            reservedBytes: objectStorage._sum.storage_quota_bytes ?? 0n,
            committedBytes: objectStorage._sum.object_stored_bytes ?? 0n,
        },
    });
}

export async function PATCH(request: NextRequest) {
    const host = request.headers.get('host');
    const origin = request.headers.get('origin');
    const site = request.headers.get('sec-fetch-site');
    if (!host || origin !== 'https://' + host || (site && site !== 'same-origin'))
        return json({ error: 'invalid_origin' }, 403);
    if (!(await resolveAdmin(request, 'superadmin'))) return json({ error: 'unauthorized' }, 401);
    const parsed = updateSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid_input' }, 400);
    const data = parsed.data;
    try {
        switch (data.action) {
            case 'policy': {
                const policy = {
                    enabled: data.enabled,
                    storage_quota_bytes: data.storage_quota_bytes,
                    storage_mode: data.storage_mode,
                    object_storage_budget_bytes: data.object_storage_budget_bytes,
                    cpu_millis: data.cpu_millis,
                    memory_bytes: data.memory_bytes,
                    max_running: data.max_running,
                    disk_reserve_bytes: data.disk_reserve_bytes,
                    idle_timeout_seconds: data.idle_timeout_seconds,
                    heartbeat_timeout_seconds: data.heartbeat_timeout_seconds,
                };
                const result = await setStudioResourcePolicy(policy);
                return json({ policy: result });
            }
            case 'account': {
                const result = await prisma.user.updateMany({
                    where: { id: data.user_id },
                    data: { toonflow_disabled: data.disabled },
                });
                return result.count === 1
                    ? json({ disabled: data.disabled })
                    : json({ error: 'account_not_found' }, 404);
            }
            case 'node': {
                const node = await setWorkerNodeState(data.node_id, data.state);
                return json({ id: node.id, state: node.state });
            }
            case 'resize': {
                const workspace = await requestWorkspaceResize(data.workspace_id, data.quota_bytes);
                return json({ id: workspace.id, state: workspace.state });
            }
            case 'convert_storage': {
                const workspace = await convertWorkspaceStorage(data.workspace_id);
                return json({ id: workspace.id, state: workspace.state, storage_mode: workspace.storage_mode });
            }
            case 'register': {
                const origin = URL.canParse(data.private_origin) ? new URL(data.private_origin) : null;
                const approved = (process.env.TOONFLOW_WORKER_DATA_ORIGINS ?? '')
                    .split(',')
                    .map((value) => value.trim());
                if (
                    !origin ||
                    origin.protocol !== 'https:' ||
                    origin.origin !== data.private_origin ||
                    !approved.includes(origin.origin)
                ) {
                    return json({ error: 'unapproved_worker_origin' }, 400);
                }
                const node = await registerWorkerNode({
                    name: data.name,
                    privateOrigin: origin.origin,
                    imageRevision: data.image_revision,
                    cpuMillis: data.cpu_millis,
                    memoryBytes: data.memory_bytes,
                    diskBytes: data.disk_bytes,
                    maxRunning: data.max_running,
                    storageMode: data.storage_mode,
                    sharedRuntime: data.shared_runtime,
                });
                return json({ registeredNode: node }, 201);
            }
        }
    } catch (error) {
        if (error instanceof StudioSchedulerError) return json({ error: error.code }, error.status);
        console.error('[creative-studio] admin action failed', error instanceof Error ? error.name : 'unknown');
        return json({ error: 'internal_error' }, 500);
    }
}
