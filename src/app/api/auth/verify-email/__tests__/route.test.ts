import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { createHash } from 'crypto';

const mockPendingFindUnique = vi.fn();
const mockPendingDeleteMany = vi.fn();
const mockEmailTokenFindUnique = vi.fn();
const mockEmailTokenUpdate = vi.fn();
const mockUserCreate = vi.fn();
const mockUserUpdate = vi.fn();
const mockTransaction = vi.fn();

vi.mock('@/lib/db', () => ({
    prisma: {
        pendingCustomerRegistration: {
            findUnique: (...args: unknown[]) => mockPendingFindUnique(...args),
            deleteMany: (...args: unknown[]) => mockPendingDeleteMany(...args),
        },
        emailVerificationToken: {
            findUnique: (...args: unknown[]) => mockEmailTokenFindUnique(...args),
            update: (...args: unknown[]) => mockEmailTokenUpdate(...args),
        },
        user: {
            create: (...args: unknown[]) => mockUserCreate(...args),
            update: (...args: unknown[]) => mockUserUpdate(...args),
        },
        $transaction: (...args: unknown[]) => mockTransaction(...args),
    },
}));

const mockWithCustomerKeyMutation = vi.fn();
vi.mock('@/lib/newapi/customer-key-mutation', () => ({
    withCustomerKeyMutation: (...args: unknown[]) => mockWithCustomerKeyMutation(...args),
}));

const mockEnqueue = vi.fn();
vi.mock('@/lib/auth/customer-provisioning-queue', () => ({
    enqueueCustomerProvisioningJob: (...args: unknown[]) => mockEnqueue(...args),
}));

const mockGetDefaultTier = vi.fn();
vi.mock('@/lib/partner/tiers', () => ({
    getDefaultCustomerTierGroup: (...args: unknown[]) => mockGetDefaultTier(...args),
}));

const mockRecordAnalytics = vi.fn();
const mockCheckIpThrottle = vi.fn();
vi.mock('@/lib/reseller/register-helper', () => ({
    checkIpThrottleAndFlag: (...args: unknown[]) => mockCheckIpThrottle(...args),
}));
vi.mock('@/lib/analytics/recorder', () => ({ record: (...args: unknown[]) => mockRecordAnalytics(...args) }));
const mockResolveTenant = vi.fn();
vi.mock('@/lib/tenant/resolve', async (importActual) => ({
    ...(await importActual<typeof import('@/lib/tenant/resolve')>()),
    resolveTenantByHost: (...args: unknown[]) => mockResolveTenant(...args),
}));

const mockSignSession = vi.fn();
const mockSetSessionCookie = vi.fn();
vi.mock('@/lib/auth/jwt', () => ({ signSession: (...args: unknown[]) => mockSignSession(...args) }));
vi.mock('@/lib/auth/session', () => ({
    setSessionCookie: (...args: unknown[]) => mockSetSessionCookie(...args),
}));

import { POST } from '../route';

function makeReq(body: unknown, host = 'llmroute.club'): NextRequest {
    return new NextRequest('http://localhost/api/auth/verify-email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', host },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    });
}

const VALID_TOKEN = 'a'.repeat(64);
const VALID_TOKEN_HASH = createHash('sha256').update(VALID_TOKEN).digest('hex');
const PORTAL_USER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('APP_URL', 'https://llmroute.club');
    mockResolveTenant.mockResolvedValue({ id: PLATFORM_TENANT_ID, status: 'active', signup_enabled: true });
    mockPendingFindUnique.mockResolvedValue(null);
    mockPendingDeleteMany.mockResolvedValue({ count: 1 });
    mockEmailTokenFindUnique.mockResolvedValue(null);
    mockEmailTokenUpdate.mockResolvedValue({ count: 1 });
    mockUserCreate.mockResolvedValue({
        id: PORTAL_USER_ID,
        email: 'pending@example.com',
        nickname: 'Pending',
        email_verified: true,
        locale: 'zh-CN',
        status: 'active',
        created_at: new Date('2026-12-28T00:00:00.000Z'),
        session_token_version: 1,
    });
    mockUserUpdate.mockResolvedValue({});
    mockTransaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) =>
        work({
            emailVerificationToken: { updateMany: mockEmailTokenUpdate },
            user: { update: mockUserUpdate },
        }),
    );
    mockWithCustomerKeyMutation.mockImplementation(async (_scope: unknown, work: (tx: unknown) => Promise<unknown>) =>
        work({
            pendingCustomerRegistration: { deleteMany: (...args: unknown[]) => mockPendingDeleteMany(...args) },
            user: { create: (...args: unknown[]) => mockUserCreate(...args) },
        }),
    );
    mockEnqueue.mockResolvedValue({ id: 'job-1', status: 'queued' });
    mockGetDefaultTier.mockResolvedValue({
        tenant_id: PLATFORM_TENANT_ID,
        key: 'default-tier',
        newapi_group: 'default-group',
    });
    mockRecordAnalytics.mockResolvedValue(undefined);
    mockCheckIpThrottle.mockResolvedValue({ flagged: false });
    mockSignSession.mockResolvedValue('signed-session');
    mockSetSessionCookie.mockImplementation((response: NextResponse) => {
        response.cookies.set('silkroad_session', 'signed-session');
    });
});

describe('POST /api/auth/verify-email', () => {
    it('activates a pending registration, queues provisioning and issues a session only after verification', async () => {
        mockPendingFindUnique.mockResolvedValue({
            id: 'pending-1',
            email: 'pending@example.com',
            password_hash: 'bcrypt-hash',
            nickname: 'Pending',
            tenant_id: PLATFORM_TENANT_ID,
            signup_ip: '203.0.113.10',
            signup_ua: 'register-test',
            invite_code: 'BONUS',
            inviter_code_id: null,
            inviter_reseller_id: null,
            attribution_expires_at: null,
            token_hash: VALID_TOKEN_HASH,
            expires_at: new Date(Date.now() + 60_000),
        });

        const response = await POST(makeReq({ token: VALID_TOKEN }));
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body).toMatchObject({ ok: true, activated: true, user: { email: 'pending@example.com' } });
        expect(response.headers.get('set-cookie')).toContain('silkroad_session=signed-session');
        expect(mockPendingFindUnique).toHaveBeenCalledWith({ where: { token_hash: VALID_TOKEN_HASH } });
        expect(mockWithCustomerKeyMutation).toHaveBeenCalledWith(
            {
                tenantId: PLATFORM_TENANT_ID,
                tierKey: 'default-tier',
                newapiGroup: 'default-group',
                requireDefault: true,
            },
            expect.any(Function),
        );
        expect(mockPendingDeleteMany).toHaveBeenCalledWith({
            where: { id: 'pending-1', token_hash: VALID_TOKEN_HASH, expires_at: { gt: expect.any(Date) } },
        });
        expect(mockUserCreate).toHaveBeenCalledWith({
            data: expect.objectContaining({
                email: 'pending@example.com',
                password_hash: 'bcrypt-hash',
                email_verified: true,
                email_verified_at: expect.any(Date),
                tenant_id: PLATFORM_TENANT_ID,
                invite_code: 'BONUS',
            }),
            select: expect.any(Object),
        });
        expect(mockEnqueue).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ userId: PORTAL_USER_ID, email: 'pending@example.com' }),
        );
        expect(mockEmailTokenFindUnique).not.toHaveBeenCalled();
    });

    it.each(['pending', 'existing'])('rejects a %s link at the exact five-minute deadline', async (kind) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            const expires_at = new Date(Date.now() + 300_000);
            if (kind === 'pending') {
                mockPendingFindUnique.mockResolvedValue({ id: 'pending-1', expires_at, tenant_id: PLATFORM_TENANT_ID });
            } else {
                mockEmailTokenFindUnique.mockResolvedValue({
                    id: 'old',
                    user_id: PORTAL_USER_ID,
                    used_at: null,
                    expires_at,
                });
            }
            vi.advanceTimersByTime(300_000);
            const response = await POST(makeReq({ token: VALID_TOKEN }));
            expect(response.status).toBe(400);
            expect((await response.json()).error).toBe('invalid_or_expired_token');
            expect(mockUserCreate).not.toHaveBeenCalled();
            expect(mockEmailTokenUpdate).not.toHaveBeenCalled();
            expect(mockEnqueue).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not activate an expired pending registration', async () => {
        mockPendingFindUnique.mockResolvedValue({
            id: 'pending-1',
            expires_at: new Date(Date.now() - 1),
        });
        const response = await POST(makeReq({ token: VALID_TOKEN }));
        expect(response.status).toBe(400);
        expect((await response.json()).error).toBe('invalid_or_expired_token');
        expect(mockUserCreate).not.toHaveBeenCalled();
        expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('still verifies an already-created legacy account atomically', async () => {
        mockEmailTokenFindUnique.mockResolvedValue({
            id: 'tok-1',
            user_id: PORTAL_USER_ID,
            used_at: null,
            expires_at: new Date(Date.now() + 12 * 60 * 60 * 1000),
        });

        const response = await POST(makeReq({ token: VALID_TOKEN }));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true, activated: false });
        expect(mockTransaction).toHaveBeenCalledOnce();
        expect(mockUserUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: PORTAL_USER_ID },
                data: expect.objectContaining({ email_verified: true, email_verified_at: expect.any(Date) }),
            }),
        );
        expect(mockEmailTokenUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: 'tok-1', used_at: null, expires_at: { gt: expect.any(Date) } },
                data: { used_at: expect.any(Date) },
            }),
        );
    });

    it('returns one generic invalid-token error when no token exists', async () => {
        const response = await POST(makeReq({ token: VALID_TOKEN }));
        expect(response.status).toBe(400);
        expect((await response.json()).error).toBe('invalid_or_expired_token');
    });

    it('rejects malformed token and non-JSON body', async () => {
        const malformed = await POST(makeReq({ token: 'not-hex' }));
        expect(malformed.status).toBe(400);
        expect((await malformed.json()).error).toBe('invalid_input');
        const invalidJson = await POST(makeReq('not json'));
        expect(invalidJson.status).toBe(400);
        expect((await invalidJson.json()).error).toBe('invalid_input');
    });
});

describe('activation boundaries', () => {
    const pending = {
        id: 'p1',
        email: 'pending@example.com',
        password_hash: 'hash',
        tenant_id: PLATFORM_TENANT_ID,
        expires_at: new Date(Date.now() + 900000),
    };
    const host = 'shop.example.com';
    const tenant = { id: 'partner-a', primary_domain: host, domains: [], status: 'active', signup_enabled: true };
    beforeEach(() => mockPendingFindUnique.mockResolvedValue(pending));

    it('uses the partner default retail group and keeps referral attribution on the verified account', async () => {
        mockPendingFindUnique.mockResolvedValue({
            ...pending,
            tenant_id: tenant.id,
            inviter_code_id: 'invite-id',
            inviter_reseller_id: 'reseller-id',
        });
        mockResolveTenant.mockResolvedValue(tenant);
        mockGetDefaultTier.mockResolvedValue({
            tenant_id: PLATFORM_TENANT_ID,
            key: 'partner-default',
            newapi_group: 'retail-group',
        });
        const res = await POST(makeReq({ token: VALID_TOKEN }, host));
        expect(res.status).toBe(200);
        expect(mockGetDefaultTier).toHaveBeenCalledWith(tenant.id);
        expect(mockWithCustomerKeyMutation).toHaveBeenCalledWith(
            {
                tenantId: PLATFORM_TENANT_ID,
                tierKey: 'partner-default',
                newapiGroup: 'retail-group',
                requireDefault: false,
            },
            expect.any(Function),
        );
        expect(mockUserCreate.mock.calls[0][0].data).toMatchObject({
            tenant_id: tenant.id,
            inviter_code_id: 'invite-id',
            inviter_reseller_id: 'reseller-id',
        });
        expect(mockEnqueue.mock.calls[0][1]).toMatchObject({
            tierKey: 'partner-default',
            newapiGroup: 'retail-group',
            initialQuota: 0,
        });
        expect(mockRecordAnalytics).toHaveBeenCalledOnce();
        expect(mockCheckIpThrottle).toHaveBeenCalledOnce();
        expect(mockSignSession).toHaveBeenCalledWith(PORTAL_USER_ID, 1);
    });

    it.each([
        { status: 'suspended' },
        { signup_enabled: false },
        { id: 'partner-b' },
        { primary_domain: 'other.example.com' },
    ])('refuses changed tenant or binding %j', async (change) => {
        mockPendingFindUnique.mockResolvedValue({ ...pending, tenant_id: tenant.id });
        mockResolveTenant.mockResolvedValue({ ...tenant, ...change });
        expect((await POST(makeReq({ token: VALID_TOKEN }, host))).status).toBe(400);
        expect(mockPendingDeleteMany).not.toHaveBeenCalled();
        expect(mockSetSessionCookie).not.toHaveBeenCalled();
    });

    it('keeps the pending record if the default tier was closed before activation', async () => {
        mockGetDefaultTier.mockResolvedValue(undefined);
        expect((await POST(makeReq({ token: VALID_TOKEN }))).status).toBe(503);
        expect(mockPendingDeleteMany).not.toHaveBeenCalled();
        expect(mockEnqueue).not.toHaveBeenCalled();
    });
    it('does not sign in or enqueue twice when another confirmation won the claim', async () => {
        mockPendingDeleteMany.mockResolvedValueOnce({ count: 0 });
        expect((await POST(makeReq({ token: VALID_TOKEN }))).status).toBe(400);
        expect(mockUserCreate).not.toHaveBeenCalled();
        expect(mockEnqueue).not.toHaveBeenCalled();
        expect(mockSignSession).not.toHaveBeenCalled();
    });
    it('propagates a queue write failure through the transaction and issues no session', async () => {
        mockEnqueue.mockRejectedValueOnce(new Error('queue unavailable'));
        const res = await POST(makeReq({ token: VALID_TOKEN }));
        expect(res.status).toBe(503);
        await expect(mockWithCustomerKeyMutation.mock.results[0].value).rejects.toThrow('queue unavailable');
        expect(mockSetSessionCookie).not.toHaveBeenCalled();
        expect(mockRecordAnalytics).not.toHaveBeenCalled();
    });
    it.each(['used', 'expired', 'raced'])('rejects a %s legacy token and never creates a session', async (state) => {
        mockPendingFindUnique.mockResolvedValue(null);
        mockEmailTokenFindUnique.mockResolvedValue({
            id: 'old',
            user_id: PORTAL_USER_ID,
            used_at: state === 'used' ? new Date() : null,
            expires_at: new Date(Date.now() + (state === 'expired' ? -1 : 60000)),
        });
        mockEmailTokenUpdate.mockResolvedValue({ count: 0 });
        expect((await POST(makeReq({ token: VALID_TOKEN }))).status).toBe(400);
        expect(mockUserUpdate).not.toHaveBeenCalled();
        expect(mockSetSessionCookie).not.toHaveBeenCalled();
    });
});
