/**
 * Registration tenant attribution and tenant-specific signup gates.
 * New signups remain pending until email verification; these tests pin the
 * tenant chosen from Host onto that pending record rather than a User row.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mockResolveTenant = vi.fn();
const mockDefaultGroup = vi.fn();
const mockPendingCreate = vi.fn();
const mockUserFindUnique = vi.fn();

vi.mock('@/lib/tenant/resolve', async (importActual) => ({
    ...(await importActual<typeof import('@/lib/tenant/resolve')>()),
    resolveTenantByHost: (...a: unknown[]) => mockResolveTenant(...a),
}));
vi.mock('@/lib/partner/tiers', () => ({ getDefaultCustomerTierGroup: (...a: unknown[]) => mockDefaultGroup(...a) }));
vi.mock('@/lib/auth/turnstile', () => ({ verifyTurnstileToken: async () => ({ ok: true }) }));
vi.mock('@/lib/reseller/register-helper', () => ({ resolveInviteCode: async () => ({ kind: 'none' }) }));
vi.mock('@/lib/email/send', () => ({ sendVerificationEmail: vi.fn(async () => ({ accepted: ['a@b.com'] })) }));
vi.mock('@/lib/url/app-url', () => ({ getAppUrl: () => 'https://llmroute.club' }));
vi.mock('bcryptjs', () => ({ hash: async () => 'bcrypt-hash' }));
const mailQuota = vi.hoisted(() => ({
    count: vi.fn(async () => 0),
    create: vi.fn(async () => ({ id: 'event-1' })),
    findFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
    deleteMany: vi.fn(),
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        async $transaction(work: (tx: unknown) => Promise<unknown>) {
            return work(this);
        },
        $queryRaw: vi.fn(),
        verificationMailEvent: mailQuota,
        user: { findUnique: (...a: unknown[]) => mockUserFindUnique(...a) },
        pendingCustomerRegistration: {
            create: (...a: unknown[]) => mockPendingCreate(...a),
            deleteMany: vi.fn(async () => ({ count: 0 })),
            findUnique: vi.fn(async () => null),
        },
    },
}));

import { POST } from '@/app/api/auth/register/route';

function req(body: object, host = 'acme.com') {
    return new NextRequest(`https://${host}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', host },
        body: JSON.stringify({ ...body, human_token: 'turnstile-token' }),
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    mockResolveTenant.mockResolvedValue({
        id: 'tenant-7',
        status: 'active',
        signup_enabled: true,
        primary_domain: 'acme.com',
        domains: [],
    });
    mockDefaultGroup.mockResolvedValue({ key: 'default', newapi_group: 'default-group' });
    mockPendingCreate.mockResolvedValue({ id: 'pending-1' });
    mockUserFindUnique.mockResolvedValue(null);
});

describe('POST /api/auth/register — tenant attribution', () => {
    it('signup_enabled=false tenant → 403 signup_disabled, no pending signup', async () => {
        mockResolveTenant.mockResolvedValue({ id: 'tenant-7', status: 'active', signup_enabled: false });
        const res = await POST(req({ email: 'a@b.com', password: 'password123' }));
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe('signup_disabled');
        expect(mockPendingCreate).not.toHaveBeenCalled();
    });

    it('partner tenant whose default tier is not open → 403 signup_unavailable, no pending signup', async () => {
        mockDefaultGroup.mockResolvedValue(undefined);
        const res = await POST(req({ email: 'a@b.com', password: 'password123' }));
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe('signup_unavailable');
        expect(mockDefaultGroup).toHaveBeenCalledWith('tenant-7');
        expect(mockPendingCreate).not.toHaveBeenCalled();
    });

    it('resolves the tenant from Host and stores it on the pending registration', async () => {
        await POST(req({ email: 'a@b.com', password: 'password123' }, 'acme.com'));
        expect(mockResolveTenant).toHaveBeenCalledWith('acme.com', true);
        expect(mockPendingCreate).toHaveBeenCalledWith({
            data: expect.objectContaining({
                email: 'a@b.com',
                tenant_id: 'tenant-7',
                password_hash: 'bcrypt-hash',
                token_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
            }),
        });
    });
});
