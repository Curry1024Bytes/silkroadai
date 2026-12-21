import { Prisma } from '@prisma/client';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { defaultDemoConfig, type DemoConfig, type DemoSession } from '@/lib/partner/demo-types';
import { simulateDemo } from '@/lib/partner/demo-simulation';

const { getCurrentUser, findUnique, lock, upsert, audit } = vi.hoisted(() => ({
    getCurrentUser: vi.fn(),
    findUnique: vi.fn(),
    lock: vi.fn(),
    upsert: vi.fn(),
    audit: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser }));
vi.mock('@/lib/config', () => ({ getEnv: () => ({ ADMIN_TOKEN: 'test-break-glass' }) }));
vi.mock('@/lib/db', () => ({
    prisma: {
        tenant: { findUnique },
        $transaction: (work: (tx: unknown) => Promise<unknown>) =>
            work({
                $queryRaw: lock,
                tenant: { findUnique },
                partnerDemo: { upsert },
                adminAuditLog: { create: audit },
            }),
    },
}));

import { GET as adminGet, PUT } from '@/app/api/admin/tenants/[id]/demo/route';
import * as partnerRoute from '@/app/api/partner/demo/route';

const tenantId = 'a04c509d-88f0-4688-bb24-ce2a3ae8848c';
const otherId = 'f12197be-0383-428f-8e12-45c758903c64';
const admin = { id: 'operator', email: 'operator@example.invalid', role: 'superadmin', status: 'active' };
const owner = { id: 'owner', role: 'staff', status: 'active', tenant_id: tenantId };
const start = Date.parse('2026-12-21T12:00:00+08:00');
const day = 86_400_000;
const config: DemoConfig = { ...defaultDemoConfig, historyDays: 0, customers: 2, models: ['video'], durationDays: 1 };
const configure = { action: 'configure', revision: 0, config };
const manual = { action: 'manual', revision: 1, seed: 314, customerId: 2, model: 'video' };
type Row = { revision: number; session: DemoSession | null };
type Tenant = { status: string; partner_owner_id: string | null; partner_demo: Row | null };
const tenants = new Map<string, Tenant>();
const network = vi.fn();

function request(method: string, path: string, body?: object, headers?: Record<string, string>) {
    return new NextRequest('https://portal.test' + path, {
        method,
        headers: {
            host: 'portal.test',
            origin: 'https://portal.test',
            'sec-fetch-site': 'same-origin',
            'content-type': 'application/json; charset=utf-8',
            ...headers,
        },
        body: body && JSON.stringify(body),
    });
}

function read(id = tenantId) {
    return adminGet(request('GET', `/api/admin/tenants/${id}/demo`), { params: Promise.resolve({ id }) });
}

function write(body: object, headers?: Record<string, string>, id = tenantId) {
    return PUT(request('PUT', `/api/admin/tenants/${id}/demo`, body, headers), { params: Promise.resolve({ id }) });
}

function view(query = '') {
    return partnerRoute.GET(request('GET', '/api/partner/demo' + query));
}

function running() {
    const session: DemoSession = {
        config,
        seed: manual.seed,
        startedAt: start,
        expiresAt: start + day,
        pauses: [],
        manual: [],
    };
    tenants.get(tenantId)!.partner_demo = { revision: 1, session };
    return session;
}

beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(Date, 'now').mockReturnValue(start);
    vi.stubGlobal('fetch', network);
    getCurrentUser.mockResolvedValue(admin);
    tenants.clear();
    tenants.set(tenantId, { status: 'active', partner_owner_id: owner.id, partner_demo: null });
    tenants.set(otherId, { status: 'active', partner_owner_id: 'other-owner', partner_demo: null });
    findUnique.mockImplementation(({ where }) => structuredClone(tenants.get(where.id) ?? null));
    upsert.mockImplementation(({ where, create, update }) => {
        const tenant = tenants.get(where.tenant_id)!;
        const data = tenant.partner_demo ? update : create;
        if (data === create) expect(data.tenant_id).toBe(where.tenant_id);
        tenant.partner_demo = {
            revision: data.revision,
            session: data.session === Prisma.DbNull ? null : structuredClone(data.session),
        };
        return tenant.partner_demo;
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    expect(network).not.toHaveBeenCalled();
});

describe('partner demo access', () => {
    it.each([null, owner, { ...admin, role: 'admin' }, { ...admin, status: 'suspended' }])(
        'requires an active superadmin to inspect or configure the session (%j)',
        async (actor) => {
            getCurrentUser.mockResolvedValue(actor);
            expect((await read()).status).toBe(401);
            expect((await write(configure)).status).toBe(401);
            expect((await write(manual)).status).toBe(401);
            expect(findUnique).not.toHaveBeenCalled();
            expect(lock).not.toHaveBeenCalled();
        },
    );

    it.each([PLATFORM_TENANT_ID, 'bad-id'])('rejects non-partner targets before accessing storage (%s)', async (id) => {
        expect((await read(id)).status).toBe(400);
        expect((await write(configure, {}, id)).status).toBe(400);
        expect(findUnique).not.toHaveBeenCalled();
        expect(lock).not.toHaveBeenCalled();
    });

    it('rejects unassigned and missing tenants', async () => {
        tenants.get(tenantId)!.partner_owner_id = null;
        tenants.delete(otherId);
        for (const id of [tenantId, otherId]) {
            expect((await read(id)).status).toBe(403);
            expect((await write(configure, {}, id)).status).toBe(404);
        }
        expect(upsert).not.toHaveBeenCalled();
        expect(audit).not.toHaveBeenCalled();
    });

    it.each([
        null,
        { ...owner, role: 'customer' },
        { ...owner, status: 'suspended' },
        { ...owner, tenant_id: PLATFORM_TENANT_ID },
        { ...owner, tenant_id: otherId },
        { ...owner, id: 'another-admin', role: 'admin' },
    ])('requires the active owner of this tenant to read the partner dashboard (%j)', async (actor) => {
        running();
        getCurrentUser.mockResolvedValue(actor);
        expect((await view()).status).toBe(403);
        expect(upsert).not.toHaveBeenCalled();
    });

    it('exposes only the read endpoint even to the active partner owner', async () => {
        running();
        getCurrentUser.mockResolvedValue(owner);
        expect(Object.keys(partnerRoute)).toEqual(['GET']);
        expect((await view()).status).toBe(200);
        expect((await write(manual)).status).toBe(401);
        expect(lock).not.toHaveBeenCalled();
        expect(audit).not.toHaveBeenCalled();
    });

    it('ignores query tenant overrides and rejects injected tenant IDs', async () => {
        running();
        getCurrentUser.mockResolvedValue({ ...owner, id: 'other-owner', tenant_id: otherId });
        expect(await (await view('?tenantId=' + tenantId)).json()).toMatchObject({ status: 'off', session: null });
        expect((await write(manual, {}, tenantId)).status).toBe(401);
        getCurrentUser.mockResolvedValue(admin);
        expect((await write({ ...manual, tenantId: otherId })).status).toBe(400);
        expect(lock).not.toHaveBeenCalled();
        expect(upsert).not.toHaveBeenCalled();
    });

    it.each<Record<string, string>>([
        { origin: 'https://other.test' },
        { origin: '' },
        { 'sec-fetch-site': 'same-site' },
        { 'sec-fetch-site': 'cross-site' },
        { 'content-type': 'text/plain' },
        { host: '' },
        { 'x-forwarded-proto': 'http' },
    ])('rejects writes without same-origin JSON headers (%j)', async (headers) => {
        expect((await write(configure, headers)).status).toBe(403);
        expect((await write(manual, headers)).status).toBe(403);
        expect(lock).not.toHaveBeenCalled();
    });

    it('blocks suspended tenant owners and lets an admin disable their demo only', async () => {
        running();
        tenants.get(tenantId)!.status = 'suspended';
        getCurrentUser.mockResolvedValue(owner);
        expect((await view()).status).toBe(403);
        getCurrentUser.mockResolvedValue(admin);
        expect((await write(manual)).status).toBe(403);
        expect((await write({ ...configure, revision: 1 })).status).toBe(403);
        expect((await write({ action: 'reset', revision: 1 })).status).toBe(403);
        expect((await write({ action: 'disable', revision: 1 })).status).toBe(200);
        expect(upsert).toHaveBeenCalledOnce();
        expect(audit).toHaveBeenCalledOnce();
    });
});

describe('partner demo configuration and lifecycle', () => {
    it.each([
        { customers: 0 },
        { customers: 501 },
        { initialBalance: 1.5 },
        { initialBalance: 10_000_001 },
        { historyDays: -1 },
        { historyDays: 31 },
        { durationDays: 0 },
        { durationDays: 31 },
        { dailyMin: 0 },
        { dailyMax: 100_001 },
        { dailyMin: config.dailyMax + 1 },
        { intervalMin: 4 },
        { intervalMax: 3601 },
        { intervalMin: config.intervalMax + 1 },
        { models: [] },
        { models: ['image', 'image'] },
        { models: ['unknown'] },
        { tenantId: otherId },
    ])('rejects invalid configuration before taking a lock (%j)', async (overrides) => {
        const res = await write({ ...configure, config: { ...config, ...overrides } });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'invalid_input' });
        expect(lock).not.toHaveBeenCalled();
    });

    it('locks one tenant, persists an isolated session and audits only the accepted configuration', async () => {
        const res = await write(configure, { 'x-forwarded-proto': 'https, http' }, tenantId.toUpperCase());
        expect(res.status).toBe(200);
        expect(res.headers.get('Cache-Control')).toBe('private, no-store');
        const info = await res.json();
        expect(info).toMatchObject({
            status: 'running',
            revision: 1,
            now: start,
            session: { config, startedAt: start, expiresAt: start + day, manual: [], pauses: [] },
        });
        expect(info.session.seed).toBeGreaterThan(0);
        expect(lock).toHaveBeenCalledWith(expect.anything(), tenantId);
        expect(lock).toHaveBeenCalledBefore(findUnique);
        expect(await (await read()).json()).toEqual(info);
        expect(await (await read(otherId)).json()).toMatchObject({ status: 'off', revision: 0, session: null });
        expect((await write(configure)).status).toBe(409);
        expect(upsert).toHaveBeenCalledOnce();
        expect(audit).toHaveBeenCalledOnce();
        expect(audit.mock.calls[0][0].data).toMatchObject({
            admin_user_id: admin.id,
            admin_email: admin.email,
            level: 'super',
            method: 'PUT',
            action: 'partner_demo_configure',
            path: `/api/admin/tenants/${tenantId}/demo`,
            target: tenantId,
        });
        expect(JSON.parse(audit.mock.calls[0][0].data.params)).toEqual(configure);
    });

    it('accepts inclusive limits and regenerates a paused session when reconfigured', async () => {
        const previous = running();
        previous.pauses.push({ start, end: null });
        previous.manual.push({ customerId: 1, model: 'video', at: start });
        vi.mocked(Date.now).mockReturnValue(start + 1000);
        const settings = {
            customers: 500,
            initialBalance: 10_000_000,
            historyDays: 30,
            durationDays: 30,
            dailyMin: 1,
            dailyMax: 100_000,
            intervalMin: 5,
            intervalMax: 3600,
            models: ['text', 'image', 'video'],
        };
        const res = await write({ ...configure, revision: 1, config: settings });
        expect(await res.json()).toMatchObject({
            status: 'running',
            revision: 2,
            session: {
                config: settings,
                startedAt: start + 1000,
                expiresAt: start + 1000 + 30 * day,
                pauses: [],
                manual: [],
            },
        });
    });

    it('propagates audit failures from the same transaction as the configuration change', async () => {
        audit.mockRejectedValueOnce(new Error('audit unavailable'));
        await expect(write(configure)).rejects.toThrow('audit unavailable');
        expect(upsert).toHaveBeenCalledBefore(audit);
    });

    it('records emergency access without granting the token a partner session', async () => {
        getCurrentUser.mockResolvedValue(null);
        const headers = { 'x-admin-token': 'test-break-glass' };
        expect((await write(configure, headers)).status).toBe(200);
        expect(audit.mock.calls[0][0].data).toMatchObject({
            level: 'break_glass',
            admin_user_id: null,
            admin_email: null,
        });
        expect((await partnerRoute.GET(request('GET', '/api/partner/demo', undefined, headers))).status).toBe(403);
    });

    it('refuses the former manual body and requires an audit for an active demo', async () => {
        running();
        expect((await write({ ...manual, action: undefined })).status).toBe(400);
        expect(lock).not.toHaveBeenCalled();
        audit.mockRejectedValueOnce(new Error('audit unavailable'));
        await expect(write(manual)).rejects.toThrow('audit unavailable');
        expect(upsert).toHaveBeenCalledBefore(audit);
    });

    it('allows one manual charge while paused, preserves expiry on reset and clears state on disable', async () => {
        running();
        const paused = await (await write({ action: 'pause', revision: 1 })).json();
        expect(paused).toMatchObject({ revision: 2, status: 'paused', session: { pauses: [{ start, end: null }] } });
        expect((await write({ action: 'pause', revision: 2 })).status).toBe(409);
        vi.mocked(Date.now).mockReturnValue(start + 60_000);
        const action = { ...manual, revision: 2 };
        const res = await write(action);
        expect(res.status).toBe(200);
        expect((await write(action)).status).toBe(409);
        getCurrentUser.mockResolvedValue(owner);
        const snapshot = await view();
        expect(snapshot.headers.get('Cache-Control')).toBe('private, no-store');
        const info = await snapshot.json();
        expect(info).toEqual(await res.json());
        expect(info).toMatchObject({
            revision: 3,
            status: 'paused',
            session: { manual: [{ at: start + 60_000, customerId: 2, model: 'video' }] },
        });
        const ledger = simulateDemo(info.session, info.now);
        expect(ledger).toMatchObject({ balance: config.initialBalance * 100 - 600, spend: 1000, cost: 600 });
        expect(ledger.customers[1].spend).toBe(1000);
        expect(audit).toHaveBeenCalledTimes(2);
        expect(audit.mock.lastCall![0].data).toMatchObject({
            action: 'partner_demo_manual',
            target: tenantId,
            admin_user_id: admin.id,
        });
        expect(JSON.parse(audit.mock.lastCall![0].data.params)).toEqual(action);

        getCurrentUser.mockResolvedValue(admin);
        const reset = await (await write({ action: 'reset', revision: 3 })).json();
        expect(reset).toMatchObject({
            revision: 4,
            status: 'paused',
            session: {
                config,
                expiresAt: start + day,
                startedAt: start + 60_000,
                pauses: [{ start: start + 60_000, end: null }],
                manual: [],
            },
        });
        vi.mocked(Date.now).mockReturnValue(start + 90_000);
        const resumed = await (await write({ action: 'resume', revision: 4 })).json();
        expect(resumed).toMatchObject({
            revision: 5,
            status: 'running',
            session: { pauses: [{ start: start + 60_000, end: start + 90_000 }] },
        });
        expect((await write({ action: 'resume', revision: 5 })).status).toBe(409);
        const disabled = await (await write({ action: 'disable', revision: 5 })).json();
        expect(disabled).toMatchObject({ revision: 6, status: 'off', session: null });
        expect(upsert.mock.lastCall![0].update.session).toBe(Prisma.DbNull);
        expect((await write(configure)).status).toBe(409);
        getCurrentUser.mockResolvedValue(owner);
        expect(await (await view()).json()).toEqual(disabled);
        getCurrentUser.mockResolvedValue(admin);
        expect((await write({ ...action, revision: 6 })).status).toBe(409);
        expect(audit.mock.calls.map(([{ data }]) => data.action)).toEqual([
            'partner_demo_pause',
            'partner_demo_manual',
            'partner_demo_reset',
            'partner_demo_resume',
            'partner_demo_disable',
        ]);
    });

    it('hides the expired session from owners at the exact deadline and permits fresh activation', async () => {
        const session = running();
        vi.mocked(Date.now).mockReturnValue(session.expiresAt);
        getCurrentUser.mockResolvedValue(owner);
        expect(await (await view()).json()).toMatchObject({ status: 'expired', session: null });
        getCurrentUser.mockResolvedValue(admin);
        expect((await write(manual)).status).toBe(409);
        expect(await (await read()).json()).toMatchObject({ status: 'expired', session });
        for (const action of ['pause', 'resume', 'reset']) {
            expect((await write({ action, revision: 1 })).status).toBe(409);
        }
        const renewed = await write({ ...configure, revision: 1 });
        expect(await renewed.json()).toMatchObject({
            status: 'running',
            revision: 2,
            session: { startedAt: start + day, expiresAt: start + 2 * day },
        });
        expect(audit).toHaveBeenCalledOnce();
    });

    it.each([
        [{ customerId: 0 }, 400],
        [{ customerId: 3 }, 400],
        [{ model: 'text' }, 400],
        [{ model: 'unknown' }, 400],
        [{ revision: -1 }, 400],
        [{ seed: 123 }, 409],
        [{ revision: 0 }, 409],
    ] as const)('rejects invalid selections and obsolete sessions (%j)', async (overrides, status) => {
        running();
        expect((await write({ ...manual, ...overrides })).status).toBe(status);
        expect(upsert).not.toHaveBeenCalled();
        expect(audit).not.toHaveBeenCalled();
    });

    it('bounds the replay log without modifying the stored revision', async () => {
        const session = running();
        session.pauses = Array.from({ length: 500 }, () => ({ start, end: start }));
        session.manual = Array.from({ length: 1000 }, () => ({ at: start, customerId: 1, model: 'video' }));
        expect((await write({ action: 'pause', revision: 1 })).status).toBe(429);
        expect((await write(manual)).status).toBe(429);
        expect(upsert).not.toHaveBeenCalled();
        expect(audit).not.toHaveBeenCalled();
    });
});
