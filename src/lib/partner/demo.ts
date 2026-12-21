import 'server-only';
import { randomInt } from 'node:crypto';
import { Prisma, type PartnerDemo } from '@prisma/client';
import { z } from 'zod';
import { type NextRequest, NextResponse } from 'next/server';
import { getAdminUser, type AdminPrincipal } from '@/lib/admin/auth';
import { prisma } from '@/lib/db';
import { isPartnerTenant } from './group';
import type { DemoInfo, DemoSession } from './demo-types';

const model = z.enum(['text', 'image', 'video']);
const revision = z.number().int().nonnegative();
const config = z
    .strictObject({
        customers: z.number().int().min(1).max(500),
        initialBalance: z.number().int().min(1).max(10_000_000),
        historyDays: z.number().int().min(0).max(30),
        dailyMin: z.number().int().min(1).max(100_000),
        dailyMax: z.number().int().min(1).max(100_000),
        intervalMin: z.number().int().min(5).max(3600),
        intervalMax: z.number().int().min(5).max(3600),
        durationDays: z.number().int().min(1).max(30),
        models: z
            .array(model)
            .min(1)
            .max(3)
            .refine((list) => new Set(list).size === list.length),
    })
    .refine((c) => c.dailyMin <= c.dailyMax && c.intervalMin <= c.intervalMax);

export const adminAction = z.union([
    z.strictObject({ action: z.literal('configure'), config, revision }),
    z.strictObject({ action: z.enum(['pause', 'resume', 'reset', 'disable']), revision }),
]);
export const manualAction = z.strictObject({
    revision,
    seed: z.number().int().positive(),
    customerId: z.number().int().positive(),
    model,
});

type Owner = { tenantId: string; userId: string };
type Change =
    | { admin: AdminPrincipal; input: z.infer<typeof adminAction> }
    | { owner: Owner; input: z.infer<typeof manualAction> };

export function demoInfo(row?: Pick<PartnerDemo, 'session' | 'revision'> | null, now = Date.now()): DemoInfo {
    // Only changeDemo writes this JSON. It contains replay inputs, never customer records.
    const session = (row?.session ?? null) as DemoSession | null;
    const status = !session
        ? 'off'
        : session.expiresAt <= now
          ? 'expired'
          : session.pauses.at(-1)?.end === null
            ? 'paused'
            : 'running';
    return { revision: row?.revision ?? 0, now, status, session };
}

export async function demoOwner(req: NextRequest): Promise<Owner | null> {
    const user = await getAdminUser(req);
    if (user?.status !== 'active' || !isPartnerTenant(user.tenant_id)) return null;
    return { tenantId: user.tenant_id, userId: user.id };
}

const select = {
    status: true,
    partner_owner_id: true,
    partner_demo: { select: { revision: true, session: true } },
} as const;

export async function readDemo(tenantId: string, userId?: string): Promise<DemoInfo | null> {
    if (!isPartnerTenant(tenantId)) return null;
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select });
    if (!tenant?.partner_owner_id || (userId && (tenant.partner_owner_id !== userId || tenant.status !== 'active')))
        return null;
    const info = demoInfo(tenant.partner_demo);
    if (userId && info.status === 'expired') info.session = null;
    return info;
}

function start(
    settings: DemoSession['config'],
    now: number,
    expiresAt = now + settings.durationDays * 86400000,
    paused = false,
): DemoSession {
    return {
        config: settings,
        seed: randomInt(1, 2 ** 32),
        startedAt: now,
        expiresAt,
        pauses: paused ? [{ start: now, end: null }] : [],
        manual: [],
    };
}

type Failure = { error: string; status: number };
const conflict = { error: 'stale_demo', status: 409 };
function transition(info: DemoInfo, input: Change['input']): DemoSession | null | Failure {
    const { session, now, status } = info;
    if (input.revision !== info.revision) return conflict;
    if ('action' in input) {
        if (input.action === 'configure') return start(input.config, now);
        if (input.action === 'disable') return session ? null : conflict;
        if (!session || status === 'expired') return conflict;
        if (input.action === 'reset') return start(session.config, now, session.expiresAt, status === 'paused');
        if (input.action === 'pause' && status === 'running') {
            if (session.pauses.length >= 500) return { error: 'pause_limit', status: 429 };
            session.pauses.push({ start: now, end: null });
        } else if (input.action === 'resume' && status === 'paused') {
            session.pauses[session.pauses.length - 1].end = now;
        } else return conflict;
    } else {
        if (!session || session.seed !== input.seed || status === 'expired') return conflict;
        if (input.customerId > session.config.customers || !session.config.models.includes(input.model))
            return { error: 'invalid_selection', status: 400 };
        if (session.manual.length >= 1000) return { error: 'manual_limit', status: 429 };
        session.manual.push({ at: now, customerId: input.customerId, model: input.model });
    }
    return session;
}

export async function changeDemo(tenantId: string, change: Change): Promise<DemoInfo | Failure> {
    if (!isPartnerTenant(tenantId)) return { error: 'invalid_tenant', status: 400 };
    return prisma.$transaction(async (tx) => {
        // Serialize even the first activation and check ownership and revision under the same lock.
        await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId}::uuid FOR UPDATE`;
        const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select });
        if (!tenant?.partner_owner_id) return { error: 'partner_not_found', status: 404 };
        if (
            'owner' in change &&
            (change.owner.tenantId !== tenantId || change.owner.userId !== tenant.partner_owner_id)
        )
            return { error: 'forbidden', status: 403 };
        if (tenant.status !== 'active' && !('admin' in change && change.input.action === 'disable'))
            return { error: 'inactive', status: 403 };
        const current = demoInfo(tenant.partner_demo);
        const next = transition(current, change.input);
        if (next && 'error' in next) return next;
        const data = {
            revision: current.revision + 1,
            session: next ? (next as unknown as Prisma.InputJsonObject) : Prisma.DbNull,
        };
        const row = await tx.partnerDemo.upsert({
            where: { tenant_id: tenantId },
            create: { tenant_id: tenantId, ...data },
            update: data,
        });
        if ('admin' in change) {
            const { admin, input } = change;
            await tx.adminAuditLog.create({
                data: {
                    admin_user_id: admin.user?.id ?? null,
                    admin_email: admin.user?.email ?? null,
                    level: admin.viaBreakGlass ? 'break_glass' : 'super',
                    action: 'partner_demo_' + input.action,
                    method: 'PUT',
                    path: `/api/admin/tenants/${tenantId}/demo`,
                    target: tenantId,
                    params: JSON.stringify(input),
                },
            });
        }
        return demoInfo(row, current.now);
    });
}

export function demoResponse(result: DemoInfo | Failure | null) {
    const data = result ?? { error: 'demo_unavailable', status: 403 };
    const headers = { 'Cache-Control': 'private, no-store' };
    return 'error' in data
        ? NextResponse.json({ error: data.error }, { status: data.status, headers })
        : NextResponse.json(data, { headers });
}

export function demoWriteAllowed(request: NextRequest) {
    const headers = request.headers;
    const site = headers.get('sec-fetch-site');
    const protocol = headers.get('x-forwarded-proto')?.split(',')[0].trim() || request.nextUrl.protocol.slice(0, -1);
    return (
        !!headers.get('host') &&
        (!site || site === 'same-origin') &&
        headers.get('origin') === `${protocol}://${headers.get('host')}` &&
        headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json'
    );
}
