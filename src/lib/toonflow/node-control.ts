import 'server-only';

import { z } from 'zod';
import { NextRequest, NextResponse } from 'next/server';
import { completeWorkerOperation, pollWorkerNode, StudioSchedulerError } from './workspace-scheduler';

const uuid = z
    .string()
    .uuid()
    .regex(/^[0-9a-f-]+$/);
const integer = z.number().int().min(0).max(2_147_483_647);
const bytes = z
    .string()
    .regex(/^(0|[1-9]\d{0,18})$/)
    .transform(BigInt)
    .refine((value) => value <= 9_223_372_036_854_775_807n);
const byteString = z.string().regex(/^(0|[1-9]\d{0,18})$/);
const objectBudget = z
    .strictObject({
        accountedBytes: byteString,
        observedBytes: byteString,
        pendingBytes: byteString,
        inventoryBytes: byteString,
        budgetBytes: byteString,
        warning: z.boolean(),
        inventoryAt: z.string().datetime({ offset: true }),
    })
    .refine((value) => {
        const counters = [
            value.accountedBytes,
            value.observedBytes,
            value.pendingBytes,
            value.inventoryBytes,
            value.budgetBytes,
        ].map(BigInt);
        return (
            counters.every((counter) => counter <= 9_223_372_036_854_775_807n) &&
            counters[4] > 0n &&
            counters[0] === counters[1] + counters[2]
        );
    });
const pollBody = z
    .object({
        busy: z.boolean().optional(),
        capacityMode: z.literal('dynamic').optional(),
        cpuMillis: integer,
        memoryBytes: bytes,
        diskBytes: bytes,
        imageRevision: z.string().regex(/^[0-9a-f]{40}$/),
        storageMode: z.enum(['local', 'object']).optional(),
        objectBudget: objectBudget.optional(),
        workspaces: z
            .array(
                z
                    .object({
                        instanceKey: z.string().regex(/^(?:[wu][0-9a-f]{32}|t[0-9a-f]{40})$/),
                        generation: integer,
                        state: z.enum(['ready', 'stopped', 'failed']),
                        storageUsedBytes: bytes,
                        cachePresent: z.boolean().optional(),
                        objectSnapshot: z
                            .string()
                            .regex(/^[0-9a-f]{64}$/)
                            .optional(),
                        objectStoredBytes: bytes.optional(),
                        activeOperations: integer,
                        activeTasks: integer,
                        lastActivityAt: z
                            .string()
                            .datetime({ offset: true })
                            .transform((value) => new Date(value))
                            .optional(),
                    })
                    .strict()
                    .refine(
                        (value) =>
                            (value.objectSnapshot === undefined) === (value.objectStoredBytes === undefined) &&
                            (value.cachePresent !== false || value.objectSnapshot !== undefined),
                    ),
            )
            .max(500),
    })
    .strict()
    .refine((value) => !value.objectBudget || value.storageMode === 'object')
    .refine((value) => new Set(value.workspaces.map((item) => item.instanceKey)).size === value.workspaces.length);
const completeBody = z
    .object({
        id: uuid,
        generation: integer.min(1),
        claimToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
        outcome: z.enum(['succeeded', 'failed', 'captured']),
        storageUsedBytes: bytes.optional(),
        cachePresent: z.boolean().optional(),
        objectSnapshot: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .optional(),
        objectStoredBytes: bytes.optional(),
        errorCode: z
            .string()
            .regex(/^[a-z][a-z0-9_]{0,63}$/)
            .optional(),
        backupId: uuid.optional(),
        backupSha256: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .optional(),
        checkpointId: uuid.optional(),
        checkpointSha256: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .optional(),
    })
    .strict()
    .refine(
        (value) =>
            (value.objectSnapshot === undefined) === (value.objectStoredBytes === undefined) &&
            (value.cachePresent !== false || value.objectSnapshot !== undefined) &&
            (value.checkpointId === undefined) === (value.checkpointSha256 === undefined) &&
            (value.checkpointId === undefined || value.outcome === 'succeeded'),
    )
    .refine(
        (value) =>
            value.outcome !== 'captured' ||
            (value.storageUsedBytes === undefined &&
                value.cachePresent === undefined &&
                value.objectSnapshot === undefined &&
                value.objectStoredBytes === undefined &&
                value.errorCode === undefined &&
                value.backupId === undefined &&
                value.backupSha256 === undefined),
    );

function result(payload: unknown, status = 200) {
    return NextResponse.json(payload, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function requestBody(request: NextRequest) {
    const max = 256 * 1024;
    if (
        !request.body ||
        Number(request.headers.get('content-length')) > max ||
        request.headers.get('content-type')?.split(';')[0] !== 'application/json'
    ) {
        throw new StudioSchedulerError('invalid_request', 400);
    }
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > max) throw new StudioSchedulerError('request_too_large', 413);
            chunks.push(value);
        }
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch {
        throw new StudioSchedulerError('invalid_request', 400);
    }
}

export async function handleNodeControl(request: NextRequest, nodeId: string, action: 'poll' | 'complete') {
    if (process.env.TOONFLOW_SELF_SERVICE_ENABLED !== 'true') return result({ error: 'unavailable' }, 404);
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!uuid.safeParse(nodeId).success || !bearer) return result({ error: 'node_unauthorized' }, 401);
    try {
        const raw = await requestBody(request);
        if (action === 'poll') {
            const body = pollBody.safeParse(raw);
            if (!body.success) return result({ error: 'invalid_request' }, 400);
            return result(await pollWorkerNode(nodeId, bearer, body.data));
        }
        const body = completeBody.safeParse(raw);
        if (!body.success) return result({ error: 'invalid_request' }, 400);
        return result(await completeWorkerOperation(nodeId, bearer, body.data));
    } catch (error) {
        if (error instanceof StudioSchedulerError) return result({ error: error.code }, error.status);
        console.warn('[toonflow/node] control request failed');
        return result({ error: 'node_control_unavailable' }, 503);
    }
}
