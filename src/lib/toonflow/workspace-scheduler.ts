import 'server-only';

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Prisma, ToonflowResourcePolicy, ToonflowWorkerNode, ToonflowWorkspace } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getToonflowConfig, studioPortalOrigin, studioTenantId } from './access';

const RUNNING = ['starting', 'ready', 'stopping', 'migrating', 'failed'];
const OPEN_OPERATION = ['pending', 'claimed'];
const CLAIM_MS = 5 * 60 * 1000;
const RELAY_CPU_MILLIS = 250;
const RELAY_MEMORY_BYTES = 128n * 1024n * 1024n;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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

function startPayload(workspace: ToonflowWorkspace, policy: ToonflowResourcePolicy) {
    return {
        quotaBytes: workspace.storage_quota_bytes.toString(),
        cpuMillis: workspace.cpu_millis,
        memoryBytes: workspace.memory_bytes.toString(),
        diskReserveBytes: policy.disk_reserve_bytes.toString(),
    };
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
    const rows = await tx.toonflowWorkspace.findMany({ where: { node_id: nodeId } });
    const transfers = await tx.toonflowWorkspaceOperation.findMany({
        where: { node_id: nodeId, kind: { in: ['restore', 'resize'] }, state: { in: OPEN_OPERATION } },
        include: { workspace: true },
    });
    const assigned = rows.reduce((sum, workspace) => sum + workspace.storage_quota_bytes, 0n);
    const outstanding = rows.reduce(
        (sum, workspace) =>
            sum +
            (workspace.storage_quota_bytes > workspace.storage_used_bytes
                ? workspace.storage_quota_bytes - workspace.storage_used_bytes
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
    const allocated = await tx.toonflowWorkspace.findMany({ where: { node_id: { not: null } } });
    const running = allocated.filter((row) => row.id !== workspace.id && RUNNING.includes(row.state));
    if (running.length >= policy.max_running) return null;
    const nodes = await tx.toonflowWorkerNode.findMany({
        where: { state: 'active', ...(workspace.node_id ? { id: workspace.node_id } : {}) },
        orderBy: [{ available_memory_bytes: 'desc' }, { id: 'asc' }],
    });
    for (const node of nodes) {
        if (!latestHeartbeat(node, policy, now)) continue;
        const nodeRunning = running.filter((row) => row.node_id === node.id);
        if (nodeRunning.length >= node.max_running) continue;
        const totalCpu = nodeRunning.reduce((total, row) => total + row.cpu_millis + RELAY_CPU_MILLIS, 0);
        const totalMemory = nodeRunning.reduce((total, row) => total + row.memory_bytes + RELAY_MEMORY_BYTES, 0n);
        // Current measured free capacity may lag recently enqueued starts.
        const pending = nodeRunning.filter((row) => row.state === 'starting' || row.state === 'migrating');
        const pendingCpu = pending.reduce((total, row) => total + row.cpu_millis + RELAY_CPU_MILLIS, 0);
        const pendingMemory = pending.reduce((total, row) => total + row.memory_bytes + RELAY_MEMORY_BYTES, 0n);
        const maxCpu = Math.min(node.cpu_millis - totalCpu, node.available_cpu_millis - pendingCpu);
        const maxMemory = smaller(node.memory_bytes - totalMemory, node.available_memory_bytes - pendingMemory);
        if (maxCpu < workspace.cpu_millis + RELAY_CPU_MILLIS || maxMemory < workspace.memory_bytes + RELAY_MEMORY_BYTES)
            continue;
        const reservations = await reservedDiskBytes(tx, node.id);
        if (diskFits(node, policy, reservations, workspace.node_id ? 0n : workspace.storage_quota_bytes)) return node;
    }
    return null;
}

async function schedule(
    tx: Prisma.TransactionClient,
    workspace: ToonflowWorkspace,
    policy: ToonflowResourcePolicy,
    now: Date,
) {
    if (!policy.enabled || (await pendingOperation(tx, workspace.id))) return workspace;
    if (!(await confirmEntitlement(tx, workspace.tenant_id, workspace.user_id))) return workspace;
    if (!['pending', 'waiting', 'stopped', 'failed'].includes(workspace.state)) return workspace;
    const node = await availableNode(tx, workspace, policy, now);
    if (!node) {
        if (workspace.node_id && workspace.state === 'failed') return workspace;
        return tx.toonflowWorkspace.update({ where: { id: workspace.id }, data: { state: 'waiting' } });
    }
    const assigned = workspace.node_id
        ? workspace
        : await tx.toonflowWorkspace.update({
              where: { id: workspace.id },
              data: { node_id: node.id },
          });
    return enqueue(tx, assigned, node.id, 'start', 'starting', startPayload(assigned, policy));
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
    activeOperations: number;
    activeTasks: number;
    lastActivityAt?: Date;
};

export type NodeReport = {
    busy?: boolean;
    cpuMillis: number;
    memoryBytes: bigint;
    diskBytes: bigint;
    imageRevision: string;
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
    await tx.toonflowWorkspace.update({
        where: { id: workspace.id },
        data: {
            storage_used_bytes: report.storageUsedBytes,
            runtime_active_operations: report.activeOperations,
            runtime_active_tasks: report.activeTasks,
            runtime_reported_at: now,
            ...(active ? { last_activity_at: now } : actualActivity ? { last_activity_at: actualActivity } : {}),
            ...(!operation && workspace.state === 'ready' && report.state !== 'ready'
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
        if (report.imageRevision !== node.image_revision)
            throw new StudioSchedulerError('image_revision_mismatch', 403);
        const now = new Date();
        await tx.toonflowWorkerNode.update({
            where: { id: nodeId },
            data: {
                heartbeat_at: now,
                available_cpu_millis: Math.min(report.cpuMillis, node.cpu_millis),
                available_memory_bytes: smaller(report.memoryBytes, node.memory_bytes),
                available_disk_bytes: smaller(report.diskBytes, node.disk_bytes),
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
        const operation = await tx.toonflowWorkspaceOperation.findFirst({
            where: {
                node_id: nodeId,
                OR: [
                    ...(policy?.enabled
                        ? [{ state: 'pending', ...(node.state === 'draining' ? { kind: { not: 'start' } } : {}) }]
                        : []),
                    { state: 'claimed', lease_until: { lte: now } },
                ],
            },
            orderBy: { created_at: 'asc' },
            include: { workspace: true },
        });
        if (!operation) return { operation: null };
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
                payload: operation.payload,
            },
        };
    });
}

export type Completion = {
    id: string;
    generation: number;
    claimToken: string;
    outcome: 'succeeded' | 'failed';
    storageUsedBytes?: bigint;
    errorCode?: string;
    backupId?: string;
    backupSha256?: string;
};

export async function completeWorkerOperation(nodeId: string, bearer: string | null, result: Completion) {
    return coordinated(async (tx) => {
        await authenticateNode(tx, nodeId, bearer);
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
        if (operation.state === result.outcome) return { accepted: true };
        if (operation.state !== 'claimed' || operation.workspace.generation !== result.generation)
            throw new StudioSchedulerError('stale_operation');
        const workspace = operation.workspace;
        if (workspace.node_id !== nodeId && operation.kind !== 'restore') throw new StudioSchedulerError('stale_node');
        const success = result.outcome === 'succeeded';
        const errorCode = success ? null : (result.errorCode ?? 'node_operation_failed');
        const payload = (operation.payload ?? {}) as Prisma.JsonObject;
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
        if (!target || target.state !== 'active' || !latestHeartbeat(target, policy, new Date()))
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
        const { workspace, node } = await stoppedWorkspace(tx, workspaceId);
        if (quotaBytes < workspace.storage_quota_bytes) throw new StudioSchedulerError('quota_shrink_unsupported', 400);
        if (quotaBytes === workspace.storage_quota_bytes) return workspace;
        if (node.state !== 'active' || !latestHeartbeat(node, policy, new Date()))
            throw new StudioSchedulerError('node_unavailable');
        const reservations = await reservedDiskBytes(tx, node.id);
        if (!diskFits(node, policy, reservations, quotaBytes - workspace.storage_quota_bytes))
            throw new StudioSchedulerError('insufficient_capacity');
        return enqueue(tx, workspace, node.id, 'resize', 'migrating', {
            quotaBytes: quotaBytes.toString(),
            diskReserveBytes: policy.disk_reserve_bytes.toString(),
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
        input.maxRunning <= 0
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
            credential_hash: hash(bearer),
            state: 'active',
        },
        select: { id: true },
    });
    return { id: row.id, bearer };
}

/** Maintenance changes share the allocation lock. A disabled node must have no
 * unsettled operation or potentially live workspace. */
export async function setWorkerNodeState(nodeId: string, state: 'active' | 'draining' | 'disabled') {
    if (!UUID.test(nodeId) || !['active', 'draining', 'disabled'].includes(state))
        throw new StudioSchedulerError('invalid_node_configuration', 400);
    return coordinated(async (tx) => {
        const node = await tx.toonflowWorkerNode.findUnique({ where: { id: nodeId } });
        if (!node) throw new StudioSchedulerError('node_not_found', 404);
        if (state === 'disabled') {
            const running = await tx.toonflowWorkspace.findFirst({
                where: { node_id: nodeId, state: { in: RUNNING } },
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
