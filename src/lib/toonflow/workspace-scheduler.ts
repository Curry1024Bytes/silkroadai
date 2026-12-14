import 'server-only';

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
    Prisma,
    type ToonflowResourcePolicy,
    type ToonflowWorkerNode,
    type ToonflowWorkspace,
    type ToonflowWorkspaceOperation,
} from '@prisma/client';
import { prisma } from '@/lib/db';
import { getToonflowConfig, studioPortalOrigin, studioTenantId } from './access';

const RUNNING = ['starting', 'ready', 'stopping', 'migrating', 'failed'];
const OPEN_OPERATION = ['pending', 'claimed'];
const CLAIM_MS = 5 * 60 * 1000;
const MAX_OPEN_CHECKPOINTS = 3;
const RELAY_CPU_MILLIS = 250;
const RELAY_MEMORY_BYTES = 128n * 1024n * 1024n;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SHA = /^[0-9a-f]{64}$/;
const REVISION = /^[0-9a-f]{40}$/;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const token = () => randomBytes(32).toString('base64url');
const smaller = (a: bigint, b: bigint) => (a < b ? a : b);

export class StudioSchedulerError extends Error {
    constructor(
        public readonly code: string,
        public readonly status = 409,
    ) {
        super(code);
    }
}

/** All allocation and operation transitions serialize on the policy row. Workload
 * calls and model requests never run inside this transaction. */
async function coordinated<T>(
    work: (tx: Prisma.TransactionClient, policy: ToonflowResourcePolicy | null) => Promise<T>,
) {
    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM toonflow_resource_policies WHERE id = 'global' FOR UPDATE`;
        return work(tx, await tx.toonflowResourcePolicy.findUnique({ where: { id: 'global' } }));
    });
}

function latestHeartbeat(node: ToonflowWorkerNode, policy: ToonflowResourcePolicy, now: Date) {
    return (
        !!node.heartbeat_at && now.getTime() - node.heartbeat_at.getTime() <= policy.heartbeat_timeout_seconds * 1_000
    );
}

export function getWorkspace(tenantId: string, userId: string) {
    return prisma.toonflowWorkspace.findUnique({
        where: { tenant_id_user_id: { tenant_id: tenantId, user_id: userId } },
    });
}

export type CheckpointStatus =
    | { state: 'disabled' | 'unavailable' }
    | { state: 'pending' | 'failed'; captured?: true }
    | { state: 'succeeded'; checkpointId: string; checkpointSha256: string };

function liveCheckpointsEnabled() {
    return process.env.TOONFLOW_LIVE_CHECKPOINTS_ENABLED === 'true';
}

function checkpointStatus(operation: Pick<ToonflowWorkspaceOperation, 'id' | 'state' | 'payload'>): CheckpointStatus {
    const { checkpointId, checkpointSha256, captureReady } = operation.payload as Prisma.JsonObject;
    const captured = captureReady === true ? { captured: true as const } : {};
    if (OPEN_OPERATION.includes(operation.state)) return { state: 'pending', ...captured };
    return operation.state === 'succeeded' &&
        checkpointId === operation.id &&
        typeof checkpointSha256 === 'string' &&
        SHA.test(checkpointSha256)
        ? { state: 'succeeded', checkpointId, checkpointSha256 }
        : { state: 'failed', ...captured };
}

/** The Shell caller must authenticate the supplied tenant and user. The request
 * ID is also the durable operation ID, so a network retry never queues twice. */
export async function requestWorkspaceCheckpoint(
    tenantId: string,
    userId: string,
    requestId: string,
): Promise<CheckpointStatus> {
    if (!UUID.test(tenantId) || !UUID.test(userId) || !UUID4.test(requestId)) return { state: 'unavailable' };
    return coordinated(async (tx, policy) => {
        const workspace = await tx.toonflowWorkspace.findUnique({
            where: { tenant_id_user_id: { tenant_id: tenantId, user_id: userId } },
            include: { node: true },
        });
        if (workspace?.shared_revision != null) return { state: 'disabled' };
        const prior = await tx.toonflowWorkspaceOperation.findUnique({ where: { id: requestId } });
        if (prior) {
            return prior.kind === 'checkpoint' && prior.workspace_id === workspace?.id
                ? checkpointStatus(prior)
                : { state: 'unavailable' };
        }
        if (!liveCheckpointsEnabled()) return { state: 'disabled' };
        const now = new Date();
        if (
            !policy?.enabled ||
            !workspace?.node ||
            workspace.state !== 'ready' ||
            workspace.storage_mode !== 'object' ||
            workspace.node.storage_mode !== 'object' ||
            !workspace.cache_present ||
            !['active', 'draining'].includes(workspace.node.state) ||
            !latestHeartbeat(workspace.node, policy, now) ||
            !(await confirmEntitlement(tx, tenantId, userId))
        ) {
            return { state: 'unavailable' };
        }

        const open = await tx.toonflowWorkspaceOperation.findMany({
            where: { workspace_id: workspace.id, state: { in: OPEN_OPERATION } },
            orderBy: { generation: 'desc' },
            take: MAX_OPEN_CHECKPOINTS,
        });
        if (open.length >= MAX_OPEN_CHECKPOINTS || open.some((operation) => operation.kind !== 'checkpoint')) {
            return { state: 'unavailable' };
        }
        // A queued checkpoint reserves its generation without fencing out the
        // current worker operation. Advance the workspace generation at claim.
        const generation = (open[0]?.generation ?? workspace.generation) + 1;
        await tx.toonflowWorkspace.update({
            where: { id: workspace.id },
            data: { last_activity_at: now },
        });
        await tx.toonflowWorkspaceOperation.create({
            data: {
                id: requestId,
                workspace_id: workspace.id,
                node_id: workspace.node.id,
                generation,
                kind: 'checkpoint',
                payload: {},
            },
        });
        return { state: 'pending' };
    });
}

export async function getWorkspaceCheckpoint(
    tenantId: string,
    userId: string,
    requestId: string,
): Promise<CheckpointStatus> {
    if (!UUID.test(tenantId) || !UUID.test(userId) || !UUID4.test(requestId)) return { state: 'unavailable' };
    const operation = await prisma.toonflowWorkspaceOperation.findUnique({
        where: { id: requestId, kind: 'checkpoint', workspace: { tenant_id: tenantId, user_id: userId } },
        select: { id: true, state: true, payload: true },
    });
    if (operation) return checkpointStatus(operation);
    return { state: liveCheckpointsEnabled() ? 'unavailable' : 'disabled' };
}

export async function getLatestWorkspaceCheckpoint(
    tenantId: string,
    userId: string,
): Promise<({ requestId: string } & CheckpointStatus) | null> {
    if (!UUID.test(tenantId) || !UUID.test(userId)) return null;
    const operation = await prisma.toonflowWorkspaceOperation.findFirst({
        where: { kind: 'checkpoint', workspace: { tenant_id: tenantId, user_id: userId } },
        orderBy: { generation: 'desc' },
        select: { id: true, state: true, payload: true },
    });
    return operation ? { requestId: operation.id, ...checkpointStatus(operation) } : null;
}

function startPayload(workspace: ToonflowWorkspace, policy: ToonflowResourcePolicy) {
    return {
        quotaBytes: workspace.storage_quota_bytes.toString(),
        cpuMillis: workspace.cpu_millis,
        memoryBytes: workspace.memory_bytes.toString(),
        diskReserveBytes: policy.disk_reserve_bytes.toString(),
        ...objectPayload(workspace),
    };
}

function objectPayload(workspace: ToonflowWorkspace) {
    return workspace.storage_mode === 'object'
        ? {
              storageMode: 'object',
              ...(workspace.object_snapshot ? { objectSnapshot: workspace.object_snapshot } : {}),
          }
        : {};
}

async function pendingOperation(tx: Prisma.TransactionClient, workspaceId: string) {
    return tx.toonflowWorkspaceOperation.findFirst({
        where: { workspace_id: workspaceId, state: { in: OPEN_OPERATION } },
    });
}

async function enqueue(
    tx: Prisma.TransactionClient,
    workspace: ToonflowWorkspace,
    nodeId: string,
    kind: string,
    state: string,
    payload: Prisma.InputJsonObject,
) {
    const generation = workspace.generation + 1;
    const updated = await tx.toonflowWorkspace.update({
        where: { id: workspace.id },
        data: { state, generation, last_error_code: null },
    });
    await tx.toonflowWorkspaceOperation.create({
        data: { workspace_id: workspace.id, node_id: nodeId, generation, kind, payload },
    });
    return updated;
}

async function reservedDiskBytes(tx: Prisma.TransactionClient, nodeId: string) {
    // The node binding persists even when the verified remote snapshot is the
    // only remaining copy. A pending hydration reserves a local volume before dispatch.
    const rows = await tx.toonflowWorkspace.findMany({ where: { node_id: nodeId, cache_present: true } });
    const transfers = await tx.toonflowWorkspaceOperation.findMany({
        where: { node_id: nodeId, kind: { in: ['restore', 'resize'] }, state: { in: OPEN_OPERATION } },
        include: { workspace: true },
    });
    const assigned = rows.reduce((sum, workspace) => sum + workspace.storage_quota_bytes, 0n);
    const outstanding = rows.reduce(
        (sum, workspace) =>
            sum +
            (workspace.storage_quota_bytes > workspace.cache_used_bytes
                ? workspace.storage_quota_bytes - workspace.cache_used_bytes
                : 0n),
        0n,
    );
    const pending = transfers.reduce((sum, operation) => {
        const quota = (operation.payload as Prisma.JsonObject).quotaBytes;
        if (typeof quota !== 'string') return sum;
        const delta =
            BigInt(quota) - (operation.workspace.node_id === nodeId ? operation.workspace.storage_quota_bytes : 0n);
        return sum + (delta > 0n ? delta : 0n);
    }, 0n);
    return { assigned: assigned + pending, outstanding: outstanding + pending };
}

async function reservedObjectBytes(tx: Prisma.TransactionClient) {
    const assigned = await tx.toonflowWorkspace.aggregate({
        where: { storage_mode: 'object', node_id: { not: null } },
        _sum: { storage_quota_bytes: true },
    });
    const resizing = await tx.toonflowWorkspaceOperation.findMany({
        where: { kind: 'resize', state: { in: OPEN_OPERATION }, workspace: { storage_mode: 'object' } },
        include: { workspace: true },
    });
    return (
        (assigned._sum.storage_quota_bytes ?? 0n) +
        resizing.reduce((sum, operation) => {
            const quota = (operation.payload as Prisma.JsonObject).quotaBytes;
            return typeof quota === 'string' ? sum + BigInt(quota) - operation.workspace.storage_quota_bytes : sum;
        }, 0n)
    );
}

async function objectBudgetFits(tx: Prisma.TransactionClient, policy: ToonflowResourcePolicy, additional: bigint) {
    return (await reservedObjectBytes(tx)) + additional <= policy.object_storage_budget_bytes;
}

function diskFits(
    node: ToonflowWorkerNode,
    policy: ToonflowResourcePolicy,
    reservations: { assigned: bigint; outstanding: bigint },
    additional: bigint,
) {
    return (
        reservations.assigned + additional + policy.disk_reserve_bytes <= node.disk_bytes &&
        reservations.outstanding + additional + policy.disk_reserve_bytes <= node.available_disk_bytes
    );
}

async function availableNode(
    tx: Prisma.TransactionClient,
    workspace: ToonflowWorkspace,
    policy: ToonflowResourcePolicy,
    now: Date,
) {
    const allocated = await tx.toonflowWorkspace.findMany({ where: { node_id: { not: null }, shared_revision: null } });
    const running = allocated.filter((row) => row.id !== workspace.id && RUNNING.includes(row.state));
    if (policy.max_running > 0 && running.length >= policy.max_running) return null;
    const nodes = await tx.toonflowWorkerNode.findMany({
        where: {
            state: 'active',
            shared_runtime: false,
            ...(workspace.node_id ? { id: workspace.node_id } : {}),
            ...(workspace.storage_mode === 'object' ? { storage_mode: 'object' } : {}),
        },
        orderBy: [{ available_memory_bytes: 'desc' }, { id: 'asc' }],
    });
    for (const node of nodes) {
        if (!latestHeartbeat(node, policy, now)) continue;
        const nodeRunning = running.filter((row) => row.node_id === node.id);
        if (node.max_running > 0 && nodeRunning.length >= node.max_running) continue;
        const dynamic = policy.max_running === 0 && node.max_running === 0;
        const totalCpu = nodeRunning.reduce((total, row) => total + row.cpu_millis + RELAY_CPU_MILLIS, 0);
        const totalMemory = nodeRunning.reduce((total, row) => total + row.memory_bytes + RELAY_MEMORY_BYTES, 0n);
        // Current measured free capacity may lag recently enqueued starts.
        const pending = nodeRunning.filter((row) => row.state === 'starting' || row.state === 'migrating');
        const pendingCpu = pending.reduce((total, row) => total + row.cpu_millis + RELAY_CPU_MILLIS, 0);
        const pendingMemory = pending.reduce((total, row) => total + row.memory_bytes + RELAY_MEMORY_BYTES, 0n);
        const maxCpu = dynamic
            ? node.available_cpu_millis - pendingCpu
            : Math.min(node.cpu_millis - totalCpu, node.available_cpu_millis - pendingCpu);
        const maxMemory = dynamic
            ? node.available_memory_bytes - pendingMemory
            : smaller(node.memory_bytes - totalMemory, node.available_memory_bytes - pendingMemory);
        if (maxCpu < workspace.cpu_millis + RELAY_CPU_MILLIS || maxMemory < workspace.memory_bytes + RELAY_MEMORY_BYTES)
            continue;
        const reservations = await reservedDiskBytes(tx, node.id);
        const additionalDisk = workspace.node_id && workspace.cache_present ? 0n : workspace.storage_quota_bytes;
        if (diskFits(node, policy, reservations, additionalDisk)) return node;
    }
    return null;
}

async function schedule(
    tx: Prisma.TransactionClient,
    workspace: ToonflowWorkspace,
    policy: ToonflowResourcePolicy,
    now: Date,
) {
    if (workspace.shared_revision != null || !policy.enabled || (await pendingOperation(tx, workspace.id)))
        return workspace;
    if (!(await confirmEntitlement(tx, workspace.tenant_id, workspace.user_id))) return workspace;
    if (!['pending', 'waiting', 'stopped', 'failed'].includes(workspace.state)) return workspace;
    const admissible =
        workspace.storage_mode !== 'object' ||
        workspace.node_id ||
        (await objectBudgetFits(tx, policy, workspace.storage_quota_bytes));
    const sharedNode = process.env.TOONFLOW_SHARED_NODE_ID;
    // Existing volumes only switch via the verified, offline import. No fallback to
    // an empty shared directory when there was ever a legacy writer.
    if (sharedNode && !workspace.node_id && workspace.generation === 0 && !workspace.legacy_imported_at) {
        const node =
            UUID.test(sharedNode) && admissible && workspace.storage_mode === 'object'
                ? await tx.toonflowWorkerNode.findUnique({ where: { id: sharedNode } })
                : null;
        if (
            node?.shared_runtime &&
            node.state === 'active' &&
            node.storage_mode === 'object' &&
            latestHeartbeat(node, policy, now)
        ) {
            return tx.toonflowWorkspace.update({
                where: { id: workspace.id },
                data: {
                    node_id: node.id,
                    state: 'ready',
                    shared_revision: 0,
                    cache_present: true,
                    cache_used_bytes: 0n,
                },
            });
        }
        return tx.toonflowWorkspace.update({ where: { id: workspace.id }, data: { state: 'waiting' } });
    }
    const node = admissible ? await availableNode(tx, workspace, policy, now) : null;
    if (!node) {
        if (workspace.node_id && workspace.state === 'failed') return workspace;
        return tx.toonflowWorkspace.update({ where: { id: workspace.id }, data: { state: 'waiting' } });
    }
    const assigned =
        workspace.node_id && workspace.cache_present
            ? workspace
            : await tx.toonflowWorkspace.update({
                  where: { id: workspace.id },
                  data: { node_id: node.id, cache_present: true, cache_used_bytes: 0n },
              });
    const payload = startPayload(assigned, policy);
    if (assigned.storage_mode === 'object' && !assigned.object_snapshot) {
        const priorStart = await tx.toonflowWorkspaceOperation.findFirst({
            where: {
                workspace_id: assigned.id,
                kind: 'start',
                state: { not: 'cancelled' },
                OR: [{ state: { not: 'failed' } }, { error_code: null }, { error_code: { not: 'compute_capacity' } }],
            },
            select: { id: true },
        });
        // Only a fresh object workspace may initialize an empty cache. Legacy
        // data conversion and retries after an accepted start require its files.
        // A capacity rejection happens before the new runtime can accept edits.
        return enqueue(tx, assigned, node.id, 'start', 'starting', {
            ...payload,
            allowInitialize: !priorStart && !assigned.legacy_imported_at,
        });
    }
    return enqueue(tx, assigned, node.id, 'start', 'starting', payload);
}

async function confirmEntitlement(tx: Prisma.TransactionClient, tenantId: string, userId: string) {
    const config = getToonflowConfig();
    const user = await tx.user.findUnique({ where: { id: userId } });
    const tenant = await tx.tenant.findUnique({ where: { id: tenantId } });
    return Boolean(
        config?.selfService &&
        user &&
        tenant &&
        studioTenantId(user) === tenantId &&
        studioPortalOrigin(user, tenant, config),
    );
}

/** Caller must authenticate the Portal identity. Recheck entitlement against
 * current persisted account, tenant and verified domain before allocating. */
export async function ensureWorkspace(tenantId: string, userId: string) {
    const config = getToonflowConfig();
    if (!config?.selfService) throw new StudioSchedulerError('studio_unavailable', 503);
    if (!UUID.test(tenantId) || !UUID.test(userId)) throw new StudioSchedulerError('invalid_identity', 403);
    return coordinated(async (tx, policy) => {
        if (!policy?.enabled) throw new StudioSchedulerError('studio_unavailable', 503);
        if (!(await confirmEntitlement(tx, tenantId, userId))) throw new StudioSchedulerError('invalid_identity', 403);
        const now = new Date();
        const existing = await tx.toonflowWorkspace.findUnique({
            where: { tenant_id_user_id: { tenant_id: tenantId, user_id: userId } },
        });
        const id = randomUUID();
        const instanceKey = 'w' + id.replaceAll('-', '');
        const host = config.sameSiteWorkspace
            ? `studio-${instanceKey}.${config.baseDomain.slice('studio.'.length)}`
            : `${instanceKey}.${config.baseDomain}`;
        const workspace = existing
            ? await tx.toonflowWorkspace.update({ where: { id: existing.id }, data: { last_activity_at: now } })
            : await tx.toonflowWorkspace.create({
                  data: {
                      id,
                      tenant_id: tenantId,
                      user_id: userId,
                      host,
                      instance_key: instanceKey,
                      storage_quota_bytes: policy.storage_quota_bytes,
                      storage_mode: policy.storage_mode,
                      cpu_millis: policy.cpu_millis,
                      memory_bytes: policy.memory_bytes,
                      last_activity_at: now,
                  },
              });
        return schedule(tx, workspace, policy, now);
    });
}

/** A fresh activity event can race a queued idle stop. Cancel only operations
 * which have never been dispatched. A dispatched stop is resolved by its node. */
export async function touchWorkspace(tenantId: string, userId: string) {
    return coordinated(async (tx) => {
        const workspace = await tx.toonflowWorkspace.findUnique({
            where: { tenant_id_user_id: { tenant_id: tenantId, user_id: userId } },
        });
        if (!workspace) return null;
        if (workspace.state === 'stopping') {
            const operation = await pendingOperation(tx, workspace.id);
            if (operation?.kind === 'stop' && operation.state === 'pending') {
                await tx.toonflowWorkspaceOperation.update({
                    where: { id: operation.id },
                    data: { state: 'cancelled' },
                });
                return tx.toonflowWorkspace.update({
                    where: { id: workspace.id },
                    data: { state: 'ready', last_activity_at: new Date() },
                });
            }
        }
        return tx.toonflowWorkspace.update({ where: { id: workspace.id }, data: { last_activity_at: new Date() } });
    });
}

export async function beginWorkspaceActivity(tenantId: string, userId: string) {
    return coordinated(async (tx) => {
        const workspace = await tx.toonflowWorkspace.findUnique({
            where: { tenant_id_user_id: { tenant_id: tenantId, user_id: userId } },
        });
        if (!workspace || workspace.state !== 'ready') throw new StudioSchedulerError('workspace_not_ready', 503);
        await tx.toonflowWorkspace.update({
            where: { id: workspace.id },
            data: { active_operations: { increment: 1 }, last_activity_at: new Date() },
        });
        return workspace.id;
    });
}

export async function endWorkspaceActivity(workspaceId: string) {
    await prisma.toonflowWorkspace.updateMany({
        where: { id: workspaceId, active_operations: { gt: 0 } },
        data: { active_operations: { decrement: 1 }, last_activity_at: new Date() },
    });
}

export type WorkspaceReport = {
    instanceKey: string;
    generation: number;
    state: 'ready' | 'stopped' | 'failed';
    storageUsedBytes: bigint;
    cachePresent?: boolean;
    objectSnapshot?: string;
    objectStoredBytes?: bigint;
    activeOperations: number;
    activeTasks: number;
    lastActivityAt?: Date;
};

export type NodeReport = {
    busy?: boolean;
    capacityMode?: 'dynamic';
    cpuMillis: number;
    memoryBytes: bigint;
    diskBytes: bigint;
    imageRevision: string;
    storageMode?: 'local' | 'object';
    objectBudget?: {
        accountedBytes: string;
        observedBytes: string;
        pendingBytes: string;
        inventoryBytes: string;
        budgetBytes: string;
        warning: boolean;
        inventoryAt: string;
    };
    workspaces: WorkspaceReport[];
};

export async function authenticateNode(tx: Prisma.TransactionClient, nodeId: string, bearer: string | null) {
    if (!UUID.test(nodeId) || !bearer || !TOKEN.test(bearer)) throw new StudioSchedulerError('node_unauthorized', 401);
    const node = await tx.toonflowWorkerNode.findUnique({ where: { id: nodeId } });
    if (
        !node ||
        !SHA.test(node.credential_hash) ||
        !timingSafeEqual(Buffer.from(hash(bearer), 'hex'), Buffer.from(node.credential_hash, 'hex'))
    ) {
        throw new StudioSchedulerError('node_unauthorized', 401);
    }
    if (!['active', 'draining'].includes(node.state)) throw new StudioSchedulerError('node_unavailable', 403);
    return node;
}

/** Validate a node model request against its current registered credential and heartbeat. */
export async function authenticateWorkerNode(nodeId: string, bearer: string | null) {
    try {
        const node = await authenticateNode(prisma, nodeId, bearer);
        const policy = await prisma.toonflowResourcePolicy.findUnique({ where: { id: 'global' } });
        return policy?.enabled && latestHeartbeat(node, policy, new Date()) ? node : null;
    } catch (error) {
        if (error instanceof StudioSchedulerError) return null;
        throw error;
    }
}

async function reconcileReport(
    tx: Prisma.TransactionClient,
    node: ToonflowWorkerNode,
    report: WorkspaceReport,
    now: Date,
) {
    const workspace = await tx.toonflowWorkspace.findUnique({ where: { instance_key: report.instanceKey } });
    if (!workspace || workspace.node_id !== node.id || workspace.generation < report.generation) return;
    if (workspace.generation > report.generation) {
        const dispatched = await tx.toonflowWorkspaceOperation.findFirst({
            where: { workspace_id: workspace.id, generation: { gt: report.generation }, state: { not: 'cancelled' } },
        });
        if (dispatched) return;
    }
    const actualActivity =
        report.lastActivityAt &&
        report.lastActivityAt <= now &&
        (!workspace.last_activity_at || report.lastActivityAt > workspace.last_activity_at)
            ? report.lastActivityAt
            : undefined;
    const active = report.activeOperations > 0 || report.activeTasks > 0;
    const operation = await pendingOperation(tx, workspace.id);
    const local = workspace.storage_mode === 'local';
    // Only a committed operation can release a cache reservation. A heartbeat
    // may discover a cache, but missing data alone never proves safe eviction.
    const cachePresent = local || report.cachePresent === true;
    const usage = cachePresent
        ? {
              storage_used_bytes: report.storageUsedBytes,
              cache_present: true,
              cache_used_bytes: report.storageUsedBytes,
          }
        : {};
    await tx.toonflowWorkspace.update({
        where: { id: workspace.id },
        data: {
            ...usage,
            runtime_active_operations: report.activeOperations,
            runtime_active_tasks: report.activeTasks,
            runtime_reported_at: now,
            ...(active ? { last_activity_at: now } : actualActivity ? { last_activity_at: actualActivity } : {}),
            ...(!operation && workspace.state === 'ready' && (report.state !== 'ready' || !cachePresent)
                ? { state: 'failed', last_error_code: 'runtime_unavailable' }
                : {}),
        },
    });
}

async function queueIdleStop(
    tx: Prisma.TransactionClient,
    node: ToonflowWorkerNode,
    policy: ToonflowResourcePolicy,
    now: Date,
) {
    const cutoff = new Date(now.getTime() - policy.idle_timeout_seconds * 1_000);
    const reportedSince = new Date(now.getTime() - policy.heartbeat_timeout_seconds * 1_000);
    const candidates = await tx.toonflowWorkspace.findMany({
        where: {
            node_id: node.id,
            state: 'ready',
            last_activity_at: { lte: cutoff },
            runtime_reported_at: { gte: reportedSince },
            active_operations: 0,
            active_tasks: 0,
            runtime_active_operations: 0,
            runtime_active_tasks: 0,
        },
        orderBy: { last_activity_at: 'asc' },
        take: 20,
    });
    for (const candidate of candidates) {
        if (!(await pendingOperation(tx, candidate.id))) await enqueue(tx, candidate, node.id, 'stop', 'stopping', {});
    }
}

/** A node only claims its own operations. A lease retry keeps the operation ID,
 * generation and parameters so that the node's durable journal can reconcile. */
export async function pollWorkerNode(nodeId: string, bearer: string | null, report: NodeReport) {
    return coordinated(async (tx, policy) => {
        const node = await authenticateNode(tx, nodeId, bearer);
        if (node.shared_runtime) throw new StudioSchedulerError('shared_node', 403);
        if (report.imageRevision !== node.image_revision)
            throw new StudioSchedulerError('image_revision_mismatch', 403);
        if (node.storage_mode !== (report.storageMode ?? 'local'))
            throw new StudioSchedulerError('storage_mode_mismatch', 403);
        const now = new Date();
        // The node registration and worker must agree before admitting workloads
        // against actual measured headroom. Keep the heartbeat useful during a
        // rolling configuration change but hold new starts until both agree.
        const matchingCapacity = (node.max_running === 0) === (report.capacityMode === 'dynamic');
        const cpuHeadroom = matchingCapacity && !report.busy ? Math.min(report.cpuMillis, node.cpu_millis) : 0;
        const memoryHeadroom = matchingCapacity && !report.busy ? smaller(report.memoryBytes, node.memory_bytes) : 0n;
        await tx.toonflowWorkerNode.update({
            where: { id: nodeId },
            data: {
                heartbeat_at: now,
                available_cpu_millis: cpuHeadroom,
                available_memory_bytes: memoryHeadroom,
                available_disk_bytes: smaller(report.diskBytes, node.disk_bytes),
                object_budget: report.objectBudget ?? Prisma.DbNull,
            },
        });
        for (const item of report.workspaces) await reconcileReport(tx, node, item, now);
        // A healthy node with a missing workspace report cannot prove that the
        // specific runtime belongs to the current generation.
        if (report.busy) return { operation: null };
        const reported = report.workspaces.map((item) => item.instanceKey);
        await tx.toonflowWorkspace.updateMany({
            where: { node_id: nodeId, state: 'ready', instance_key: { notIn: reported } },
            data: { state: 'failed', last_error_code: 'runtime_missing', runtime_reported_at: null },
        });
        if (policy?.enabled) {
            await queueIdleStop(tx, node, policy, now);
            const waiting = await tx.toonflowWorkspace.findMany({
                where: { state: 'waiting', OR: [{ node_id: null }, { node_id: node.id }] },
                orderBy: { created_at: 'asc' },
                take: 10,
            });
            for (const workspace of waiting) await schedule(tx, workspace, policy, now);
        }
        // A disabled global policy prevents new operations while allowing previously
        // dispatched work to reconcile safely. Drain mode still permits stop/backup.
        let operation = await tx.toonflowWorkspaceOperation.findFirst({
            where: {
                node_id: nodeId,
                OR: [
                    ...(policy?.enabled
                        ? [
                              {
                                  state: 'pending',
                                  workspace: { operations: { none: { state: 'claimed' } } },
                                  ...(node.state === 'draining' ? { kind: { not: 'start' } } : {}),
                                  // Defer an unclaimed start until the current measured
                                  // headroom can fit it. Other lifecycle operations and
                                  // recovery of expired claims can still proceed.
                                  ...(node.max_running === 0 || !matchingCapacity
                                      ? {
                                            OR: [
                                                { kind: { not: 'start' } },
                                                {
                                                    kind: 'start',
                                                    workspace: {
                                                        cpu_millis: { lte: cpuHeadroom - RELAY_CPU_MILLIS },
                                                        memory_bytes: { lte: memoryHeadroom - RELAY_MEMORY_BYTES },
                                                    },
                                                },
                                            ],
                                        }
                                      : {}),
                              },
                          ]
                        : []),
                    { state: 'claimed', lease_until: { lte: now } },
                ],
            },
            orderBy: { created_at: 'asc' },
            include: { workspace: true },
        });
        if (!operation) return { operation: null };
        if (operation.kind === 'checkpoint' && operation.state === 'pending') {
            // Transaction start timestamps can predate another request that
            // first acquired the policy lock. Generation defines queue order.
            operation = await tx.toonflowWorkspaceOperation.findFirstOrThrow({
                where: { workspace_id: operation.workspace_id, kind: 'checkpoint', state: 'pending' },
                orderBy: { generation: 'asc' },
                include: { workspace: true },
            });
            if (operation.generation !== operation.workspace.generation + 1)
                throw new StudioSchedulerError('operation_generation_mismatch');
            await tx.toonflowWorkspace.update({
                where: { id: operation.workspace_id },
                data: { generation: operation.generation },
            });
            if (
                operation.workspace.state !== 'ready' ||
                operation.workspace.node_id !== nodeId ||
                !(await confirmEntitlement(tx, operation.workspace.tenant_id, operation.workspace.user_id))
            ) {
                await tx.toonflowWorkspaceOperation.update({
                    where: { id: operation.id },
                    data: { state: 'cancelled', error_code: 'workspace_not_ready' },
                });
                return { operation: null };
            }
            operation.workspace.generation = operation.generation;
        }
        if (
            operation.kind === 'start' &&
            operation.state === 'pending' &&
            !(await confirmEntitlement(tx, operation.workspace.tenant_id, operation.workspace.user_id))
        ) {
            await tx.toonflowWorkspaceOperation.update({
                where: { id: operation.id },
                data: { state: 'cancelled', error_code: 'account_unavailable' },
            });
            await tx.toonflowWorkspace.update({
                where: { id: operation.workspace_id },
                data: { state: 'waiting', last_error_code: 'account_unavailable' },
            });
            return { operation: null };
        }
        if (operation.workspace.generation !== operation.generation)
            throw new StudioSchedulerError('operation_generation_mismatch');
        const claimToken = token();
        const leaseUntil = new Date(now.getTime() + CLAIM_MS);
        await tx.toonflowWorkspaceOperation.update({
            where: { id: operation.id },
            data: { state: 'claimed', claim_token_hash: hash(claimToken), lease_until: leaseUntil },
        });
        return {
            operation: {
                id: operation.id,
                kind: operation.kind,
                workspaceId: operation.workspace_id,
                instanceKey: operation.workspace.instance_key,
                generation: operation.generation,
                claimToken,
                leaseUntil: leaseUntil.toISOString(),
                payload: operation.kind === 'checkpoint' ? {} : operation.payload,
            },
        };
    });
}

export type Completion = {
    id: string;
    generation: number;
    claimToken: string;
    outcome: 'succeeded' | 'failed' | 'captured';
    storageUsedBytes?: bigint;
    cachePresent?: boolean;
    objectSnapshot?: string;
    objectStoredBytes?: bigint;
    errorCode?: string;
    backupId?: string;
    backupSha256?: string;
    checkpointId?: string;
    checkpointSha256?: string;
};

export async function completeWorkerOperation(nodeId: string, bearer: string | null, result: Completion) {
    return coordinated(async (tx) => {
        const node = await authenticateNode(tx, nodeId, bearer);
        const operation = await tx.toonflowWorkspaceOperation.findUnique({
            where: { id: result.id },
            include: { workspace: true },
        });
        if (
            !operation ||
            operation.node_id !== nodeId ||
            operation.generation !== result.generation ||
            operation.claim_token_hash !== hash(result.claimToken)
        ) {
            throw new StudioSchedulerError('stale_operation');
        }
        const checkpoint = operation.kind === 'checkpoint';
        const success = result.outcome === 'succeeded';
        const payload = (operation.payload ?? {}) as Prisma.JsonObject;
        if (result.outcome === 'captured') {
            if (!checkpoint) throw new StudioSchedulerError('invalid_checkpoint_result');
            // An acknowledged capture can be replayed while uploading, or after
            // the same operation has reached its terminal outcome.
            if (payload.captureReady === true && ['succeeded', 'failed'].includes(operation.state))
                return { accepted: true };
            if (operation.state !== 'claimed' || operation.workspace.generation !== result.generation)
                throw new StudioSchedulerError('stale_operation');
            if (operation.workspace.node_id !== nodeId) throw new StudioSchedulerError('stale_node');
            if (payload.captureReady !== true) {
                await tx.toonflowWorkspaceOperation.update({
                    where: { id: operation.id },
                    data: { payload: { ...payload, captureReady: true } },
                });
            }
            return { accepted: true };
        }
        const { checkpointId, checkpointSha256 } = result;
        const hasCheckpoint = checkpointId !== undefined || checkpointSha256 !== undefined;
        if (
            checkpoint && success
                ? checkpointId !== operation.id || !checkpointSha256 || !SHA.test(checkpointSha256)
                : hasCheckpoint
        ) {
            throw new StudioSchedulerError('invalid_checkpoint_result');
        }
        if (operation.state === result.outcome) {
            if (checkpoint && success && payload.checkpointSha256 !== checkpointSha256) {
                throw new StudioSchedulerError('invalid_checkpoint_result');
            }
            return { accepted: true };
        }
        if (operation.state !== 'claimed' || operation.workspace.generation !== result.generation)
            throw new StudioSchedulerError('stale_operation');
        const workspace = operation.workspace;
        if (workspace.node_id !== nodeId && operation.kind !== 'restore') throw new StudioSchedulerError('stale_node');
        const errorCode = success ? null : (result.errorCode ?? 'node_operation_failed');
        if (checkpoint) {
            await tx.toonflowWorkspaceOperation.update({
                where: { id: operation.id },
                data: {
                    state: result.outcome,
                    error_code: errorCode,
                    ...(checkpointSha256
                        ? { payload: { ...payload, checkpointId: operation.id, checkpointSha256 } }
                        : {}),
                },
            });
            return { accepted: true };
        }
        if (
            success &&
            operation.kind === 'backup' &&
            (!result.backupId ||
                result.backupId !== operation.id ||
                !result.backupSha256 ||
                !SHA.test(result.backupSha256))
        ) {
            throw new StudioSchedulerError('invalid_backup_result');
        }
        const remote = workspace.storage_mode === 'object';
        const hasSnapshot =
            result.objectSnapshot !== undefined &&
            result.objectStoredBytes !== undefined &&
            SHA.test(result.objectSnapshot) &&
            result.objectStoredBytes >= 0n &&
            result.objectStoredBytes <= workspace.storage_quota_bytes;
        if (success && remote) {
            if (operation.kind === 'stop') {
                if (!hasSnapshot || result.cachePresent === undefined)
                    throw new StudioSchedulerError('invalid_object_storage_result');
            } else if (operation.kind !== 'inspect' && result.cachePresent !== true) {
                throw new StudioSchedulerError('invalid_object_storage_result');
            }
            if (
                operation.kind !== 'stop' &&
                workspace.object_snapshot &&
                (!hasSnapshot ||
                    result.objectSnapshot !== workspace.object_snapshot ||
                    result.objectStoredBytes !== workspace.object_stored_bytes)
            )
                throw new StudioSchedulerError('object_snapshot_mismatch');
        }
        const evicted = remote && success && operation.kind === 'stop' && result.cachePresent === false && hasSnapshot;
        const capacityDeferred =
            node.max_running === 0 && operation.kind === 'start' && !success && errorCode === 'compute_capacity';
        if (node.max_running === 0 && (operation.kind === 'start' || operation.kind === 'restore')) {
            // The preceding heartbeat predates this operation. Prevent new
            // admission with a freed startup reservation and stale measurements.
            await tx.toonflowWorkerNode.update({
                where: { id: nodeId },
                data: { available_cpu_millis: 0, available_memory_bytes: 0n },
            });
        }
        await tx.toonflowWorkspaceOperation.update({
            where: { id: operation.id },
            data: {
                state: result.outcome,
                error_code: errorCode,
                ...(success && operation.kind === 'backup'
                    ? { payload: { ...payload, backupId: result.backupId!, backupSha256: result.backupSha256! } }
                    : {}),
            },
        });
        const state =
            operation.kind === 'inspect'
                ? workspace.state
                : operation.kind === 'backup'
                  ? 'stopped'
                  : operation.kind === 'restore' && !success
                    ? 'migrating'
                    : success
                      ? operation.kind === 'start'
                          ? 'ready'
                          : 'stopped'
                      : capacityDeferred
                        ? 'waiting'
                        : operation.kind === 'stop' && errorCode === 'workspace_busy'
                          ? 'ready'
                          : 'failed';
        await tx.toonflowWorkspace.update({
            where: { id: workspace.id },
            data: {
                state,
                ...(success && operation.kind === 'restore' ? { node_id: nodeId } : {}),
                ...(success && operation.kind === 'resize' && typeof payload.quotaBytes === 'string'
                    ? { storage_quota_bytes: BigInt(payload.quotaBytes) }
                    : {}),
                ...(result.storageUsedBytes !== undefined ? { storage_used_bytes: result.storageUsedBytes } : {}),
                ...(remote && operation.kind === 'stop' && hasSnapshot
                    ? { object_snapshot: result.objectSnapshot, object_stored_bytes: result.objectStoredBytes }
                    : {}),
                ...(evicted
                    ? { cache_present: false, cache_used_bytes: 0n, storage_used_bytes: result.objectStoredBytes }
                    : result.storageUsedBytes !== undefined
                      ? { cache_present: true, cache_used_bytes: result.storageUsedBytes }
                      : {}),
                last_activity_at: new Date(),
                last_error_code: errorCode,
            },
        });
        return { accepted: true };
    });
}

async function stoppedWorkspace(tx: Prisma.TransactionClient, workspaceId: string) {
    const row = await tx.toonflowWorkspace.findUnique({ where: { id: workspaceId }, include: { node: true } });
    if (
        !row ||
        !row.node ||
        row.state !== 'stopped' ||
        row.active_operations ||
        row.active_tasks ||
        row.runtime_active_operations ||
        row.runtime_active_tasks ||
        (await pendingOperation(tx, workspaceId))
    ) {
        throw new StudioSchedulerError('workspace_not_safely_stopped');
    }
    return { workspace: row, node: row.node };
}

/** Administrative backup. A backup operation also acts as the source-side
 * fence for a later migration; storage is never detached merely on timeout. */
export async function requestWorkspaceBackup(workspaceId: string) {
    return coordinated(async (tx, policy) => {
        const { workspace, node } = await stoppedWorkspace(tx, workspaceId);
        if (
            !policy?.enabled ||
            !latestHeartbeat(node, policy, new Date()) ||
            !['active', 'draining'].includes(node.state)
        )
            throw new StudioSchedulerError('node_unavailable');
        if (!workspace.cache_present) {
            if (!diskFits(node, policy, await reservedDiskBytes(tx, node.id), workspace.storage_quota_bytes))
                throw new StudioSchedulerError('insufficient_capacity');
            await tx.toonflowWorkspace.update({ where: { id: workspaceId }, data: { cache_present: true } });
        }
        return enqueue(tx, workspace, node.id, 'backup', 'migrating', {});
    });
}

/** Transfer the verified backup archive over the operator's private transfer
 * channel first. The target verifies its contents and identity before restore. */
export async function requestWorkspaceMigration(workspaceId: string, backupId: string, destinationNodeId: string) {
    return coordinated(async (tx, policy) => {
        if (!policy?.enabled) throw new StudioSchedulerError('studio_unavailable', 503);
        const workspace = await tx.toonflowWorkspace.findUnique({ where: { id: workspaceId } });
        const backup = await tx.toonflowWorkspaceOperation.findUnique({ where: { id: backupId } });
        if (
            !workspace ||
            !workspace.node_id ||
            !backup ||
            backup.workspace_id !== workspaceId ||
            backup.node_id !== workspace.node_id ||
            backup.kind !== 'backup' ||
            backup.state !== 'succeeded' ||
            destinationNodeId === workspace.node_id ||
            (await pendingOperation(tx, workspaceId))
        )
            throw new StudioSchedulerError('invalid_migration');
        const payload = backup.payload as Prisma.JsonObject;
        if (
            payload.backupId !== backup.id ||
            typeof payload.backupSha256 !== 'string' ||
            !SHA.test(payload.backupSha256)
        )
            throw new StudioSchedulerError('invalid_backup_result');
        if (workspace.state === 'stopped') {
            // Any operation after backup may have changed the original source.
            await stoppedWorkspace(tx, workspaceId);
            if (workspace.generation !== backup.generation) throw new StudioSchedulerError('backup_not_current');
        } else if (workspace.state === 'migrating') {
            const previous = await tx.toonflowWorkspaceOperation.findUnique({
                where: { workspace_id_generation: { workspace_id: workspaceId, generation: workspace.generation } },
            });
            if (
                !previous ||
                previous.kind !== 'restore' ||
                previous.state !== 'failed' ||
                previous.node_id !== destinationNodeId ||
                (previous.payload as Prisma.JsonObject).backupId !== backupId
            )
                throw new StudioSchedulerError('migration_requires_reconciliation');
        } else throw new StudioSchedulerError('workspace_not_safely_stopped');
        const target = await tx.toonflowWorkerNode.findUnique({ where: { id: destinationNodeId } });
        if (
            !target ||
            target.shared_runtime ||
            target.state !== 'active' ||
            !latestHeartbeat(target, policy, new Date()) ||
            (workspace.storage_mode === 'object' && target.storage_mode !== 'object')
        )
            throw new StudioSchedulerError('node_unavailable');
        const reservations = await reservedDiskBytes(tx, target.id);
        if (!diskFits(target, policy, reservations, workspace.storage_quota_bytes))
            throw new StudioSchedulerError('insufficient_capacity');
        return enqueue(tx, workspace, target.id, 'restore', 'migrating', {
            ...startPayload(workspace, policy),
            backupId,
            backupSha256: payload.backupSha256,
        });
    });
}

export async function requestWorkspaceResize(workspaceId: string, quotaBytes: bigint) {
    return coordinated(async (tx, policy) => {
        if (!policy?.enabled || quotaBytes <= 0n) throw new StudioSchedulerError('invalid_storage_quota', 400);
        const shared = await tx.toonflowWorkspace.findFirst({
            where: { id: workspaceId, shared_revision: { not: null } },
        });
        if (shared) {
            const additional = quotaBytes - shared.storage_quota_bytes;
            if (additional < 0n) throw new StudioSchedulerError('quota_shrink_unsupported', 400);
            if (additional === 0n) return shared;
            if (!(await objectBudgetFits(tx, policy, additional)))
                throw new StudioSchedulerError('object_storage_capacity');
            return tx.toonflowWorkspace.update({
                where: { id: workspaceId },
                data: { storage_quota_bytes: quotaBytes },
            });
        }
        const { workspace, node } = await stoppedWorkspace(tx, workspaceId);
        if (quotaBytes < workspace.storage_quota_bytes) throw new StudioSchedulerError('quota_shrink_unsupported', 400);
        if (quotaBytes === workspace.storage_quota_bytes) return workspace;
        if (node.state !== 'active' || !latestHeartbeat(node, policy, new Date()))
            throw new StudioSchedulerError('node_unavailable');
        const additional = quotaBytes - workspace.storage_quota_bytes;
        if (workspace.storage_mode === 'object' && !(await objectBudgetFits(tx, policy, additional)))
            throw new StudioSchedulerError('object_storage_capacity');
        const reservations = await reservedDiskBytes(tx, node.id);
        if (!diskFits(node, policy, reservations, workspace.cache_present ? additional : quotaBytes))
            throw new StudioSchedulerError('insufficient_capacity');
        if (!workspace.cache_present)
            await tx.toonflowWorkspace.update({ where: { id: workspaceId }, data: { cache_present: true } });
        return enqueue(tx, workspace, node.id, 'resize', 'migrating', {
            quotaBytes: quotaBytes.toString(),
            diskReserveBytes: policy.disk_reserve_bytes.toString(),
        });
    });
}

// Adopt an existing stopped local workspace without changing its identity or
// discarding any local data. The next run uses the object-capable worker; its
// successful stop commits the first snapshot before eviction is permissible.
export async function convertWorkspaceStorage(workspaceId: string) {
    return coordinated(async (tx, policy) => {
        if (!policy?.enabled) throw new StudioSchedulerError('studio_unavailable', 503);
        const { workspace, node } = await stoppedWorkspace(tx, workspaceId);
        if (workspace.storage_mode === 'object') return workspace;
        if (node.storage_mode !== 'object' || node.state !== 'active' || !latestHeartbeat(node, policy, new Date()))
            throw new StudioSchedulerError('node_unavailable');
        if (!(await objectBudgetFits(tx, policy, workspace.storage_quota_bytes)))
            throw new StudioSchedulerError('object_storage_capacity');
        return tx.toonflowWorkspace.update({
            where: { id: workspaceId },
            data: { storage_mode: 'object', state: 'waiting' },
        });
    });
}

type ResourcePolicyInput = Omit<
    ToonflowResourcePolicy,
    'id' | 'created_at' | 'updated_at' | 'storage_mode' | 'object_storage_budget_bytes'
> &
    Partial<Pick<ToonflowResourcePolicy, 'storage_mode' | 'object_storage_budget_bytes'>>;

export async function setStudioResourcePolicy(input: ResourcePolicyInput) {
    return coordinated(async (tx, existing) => {
        const storageMode = input.storage_mode ?? existing?.storage_mode ?? 'local';
        const objectBudget = input.object_storage_budget_bytes ?? existing?.object_storage_budget_bytes ?? 0n;
        if (
            !Number.isSafeInteger(input.max_running) ||
            input.max_running < 0 ||
            !['local', 'object'].includes(storageMode) ||
            objectBudget < 0n ||
            (storageMode === 'object' && objectBudget < input.storage_quota_bytes)
        )
            throw new StudioSchedulerError('invalid_storage_policy', 400);
        if (objectBudget < (await reservedObjectBytes(tx))) throw new StudioSchedulerError('object_storage_capacity');
        const policy = { ...input, storage_mode: storageMode, object_storage_budget_bytes: objectBudget };
        return tx.toonflowResourcePolicy.upsert({
            where: { id: 'global' },
            create: { id: 'global', ...policy },
            update: policy,
        });
    });
}

/** Operator-side node registration returns one fresh token. Only its hash reaches PostgreSQL. */
export async function registerWorkerNode(input: {
    name: string;
    privateOrigin: string;
    imageRevision: string;
    cpuMillis: number;
    memoryBytes: bigint;
    diskBytes: bigint;
    maxRunning: number;
    storageMode?: 'local' | 'object';
    sharedRuntime?: boolean;
}) {
    const origin = new URL(input.privateOrigin);
    if (
        origin.protocol !== 'https:' ||
        origin.origin !== input.privateOrigin ||
        !REVISION.test(input.imageRevision) ||
        !input.name.trim() ||
        !Number.isSafeInteger(input.cpuMillis) ||
        input.cpuMillis <= 0 ||
        input.memoryBytes <= 0n ||
        input.diskBytes <= 0n ||
        !Number.isSafeInteger(input.maxRunning) ||
        input.maxRunning < 0 ||
        (input.sharedRuntime && input.storageMode !== 'object') ||
        !['local', 'object'].includes(input.storageMode ?? 'local')
    )
        throw new StudioSchedulerError('invalid_node_configuration', 400);
    const bearer = token();
    const row = await prisma.toonflowWorkerNode.create({
        data: {
            name: input.name,
            private_origin: input.privateOrigin,
            image_revision: input.imageRevision,
            cpu_millis: input.cpuMillis,
            memory_bytes: input.memoryBytes,
            disk_bytes: input.diskBytes,
            max_running: input.maxRunning,
            storage_mode: input.storageMode ?? 'local',
            shared_runtime: input.sharedRuntime === true,
            credential_hash: hash(bearer),
            state: 'active',
        },
        select: { id: true },
    });
    return { id: row.id, bearer };
}

/** Maintenance changes share the allocation lock. A disabled node must have no
 * unsettled operation or potentially live dedicated workspace. Shared workspaces
 * stay ready on disk. Disable only after draining and stopping the shared service. */
export async function setWorkerNodeState(nodeId: string, state: 'active' | 'draining' | 'disabled') {
    if (!UUID.test(nodeId) || !['active', 'draining', 'disabled'].includes(state))
        throw new StudioSchedulerError('invalid_node_configuration', 400);
    return coordinated(async (tx, policy) => {
        const node = await tx.toonflowWorkerNode.findUnique({ where: { id: nodeId } });
        if (!node) throw new StudioSchedulerError('node_not_found', 404);
        if (state === 'disabled') {
            if (
                node.shared_runtime &&
                node.state !== 'disabled' &&
                (node.state !== 'draining' || (policy && latestHeartbeat(node, policy, new Date())))
            )
                throw new StudioSchedulerError('node_has_active_workspaces');
            const running = await tx.toonflowWorkspace.findFirst({
                where: { node_id: nodeId, shared_revision: null, state: { in: RUNNING } },
            });
            const pending = await tx.toonflowWorkspaceOperation.findFirst({
                where: { node_id: nodeId, state: { in: OPEN_OPERATION } },
            });
            if (running || pending) throw new StudioSchedulerError('node_has_active_workspaces');
        }
        return tx.toonflowWorkerNode.update({
            where: { id: nodeId },
            data: { state },
            select: { id: true, state: true },
        });
    });
}
