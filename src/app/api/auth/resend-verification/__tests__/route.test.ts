import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mockUserFindUnique = vi.fn();
const mockTokenFindFirst = vi.fn();
const mockTokenCreate = vi.fn();
const mockTokenDelete = vi.fn();
const mockPendingFindUnique = vi.fn();
const mockPendingDeleteMany = vi.fn();
const mockPendingUpdateMany = vi.fn();
const mockResolveTenant = vi.fn();

vi.mock('@/lib/tenant/resolve', async (importActual) => ({
    ...(await importActual<typeof import('@/lib/tenant/resolve')>()),
    resolveTenantByHost: (...args: unknown[]) => mockResolveTenant(...args),
}));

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
        user: {
            findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
        },
        emailVerificationToken: {
            findFirst: (...args: unknown[]) => mockTokenFindFirst(...args),
            create: (...args: unknown[]) => mockTokenCreate(...args),
            deleteMany: (...args: unknown[]) => mockTokenDelete(...args),
        },
        pendingCustomerRegistration: {
            findUnique: (...args: unknown[]) => mockPendingFindUnique(...args),
            deleteMany: (...args: unknown[]) => mockPendingDeleteMany(...args),
            updateMany: (...args: unknown[]) => mockPendingUpdateMany(...args),
        },
    },
}));

const mockSendVerificationEmail = vi.fn();
vi.mock('@/lib/email/send', () => ({
    sendVerificationEmail: (...args: unknown[]) => mockSendVerificationEmail(...args),
}));

import { POST } from '../route';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { getAppUrl } from '@/lib/url/app-url';

function makeReq(body: unknown, host = 'llmroute.club'): NextRequest {
    return new NextRequest('http://localhost/api/auth/resend-verification', {
        method: 'POST',
        headers: { 'content-type': 'application/json', host },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    });
}

const PORTAL_USER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

afterEach(() => {
    vi.useRealTimers();
});

beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    mockTokenCreate.mockResolvedValue({ id: 'tok-1' });
    mockPendingFindUnique.mockResolvedValue(null);
    mockPendingDeleteMany.mockResolvedValue({ count: 0 });
    mockPendingUpdateMany.mockResolvedValue({ count: 1 });
    vi.stubEnv('APP_URL', 'https://llmroute.club');
    mockResolveTenant.mockResolvedValue({ id: PLATFORM_TENANT_ID, status: 'active', signup_enabled: true });
    mockSendVerificationEmail.mockResolvedValue({
        messageId: '<test@example>',
        accepted: ['ok'],
        rejected: [],
    });
});

describe('POST /api/auth/resend-verification', () => {
    it('200 when unverified email exists: creates token + sends email', async () => {
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            email: 'unverified@llmroute.club',
            email_verified_at: null,
            status: 'active',
        });
        mockTokenFindFirst.mockResolvedValue(null);

        const res = await POST(makeReq({ email: 'Unverified@LLmRoute.club' }));
        const body = await res.json();

        expect(res.status).toBe(200);
        expect(body).toEqual({ ok: true });
        expect(mockUserFindUnique).toHaveBeenCalledWith(
            expect.objectContaining({ where: { email: 'unverified@llmroute.club' } }),
        );
        expect(mockTokenCreate).toHaveBeenCalledTimes(1);
        const createArgs = mockTokenCreate.mock.calls[0][0] as {
            data: { user_id: string; token_hash: string; expires_at: Date };
        };
        expect(createArgs.data.user_id).toBe(PORTAL_USER_ID);
        expect(createArgs.data.token_hash).toMatch(/^[a-f0-9]{64}$/);
        expect(createArgs.data.expires_at.getTime() - Date.now()).toBe(300_000);
        expect(mockTokenFindFirst).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ created_at: { gt: new Date(Date.now() - 60_000) } }),
            }),
        );
        expect(mockSendVerificationEmail).toHaveBeenCalledTimes(1);
        const mailArgs = mockSendVerificationEmail.mock.calls[0][0] as {
            to: string;
            verifyUrl: string;
            expiresInMinutes: number;
        };
        expect(mailArgs.to).toBe('unverified@llmroute.club');
        expect(mailArgs.verifyUrl).toMatch(/\/verify-email\?token=[a-f0-9]{64}$/);
        expect(mailArgs.expiresInMinutes).toBe(5);
    });

    it('blocks pending resends at 59,999 ms, then rotates the link for five minutes at 60,000 ms', async () => {
        mockUserFindUnique.mockResolvedValue(null);
        mockPendingFindUnique.mockResolvedValue({
            id: 'pending-1',
            email: 'pending@llmroute.club',
            tenant_id: PLATFORM_TENANT_ID,
            token_hash: 'b'.repeat(64),
            expires_at: new Date(Date.now() + 300_000),
            verification_sent_at: new Date(),
        });

        vi.advanceTimersByTime(59_999);
        await POST(makeReq({ email: 'pending@llmroute.club' }));
        expect(mockPendingUpdateMany).not.toHaveBeenCalled();
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
        expect(mailQuota.create).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1);
        const response = await POST(makeReq({ email: 'pending@llmroute.club' }));

        expect(response.status).toBe(200);
        expect(mockPendingUpdateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: 'pending-1', token_hash: 'b'.repeat(64), expires_at: { gt: expect.any(Date) } },
                data: expect.objectContaining({
                    token_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
                    expires_at: new Date(Date.now() + 300_000),
                    verification_sent_at: new Date(),
                }),
            }),
        );
        expect(mockSendVerificationEmail).toHaveBeenCalledWith(
            expect.objectContaining({ to: 'pending@llmroute.club', expiresInMinutes: 5 }),
        );
    });

    it('sends a platform link for a white-label member and ignores a different tenant', async () => {
        mockResolveTenant.mockResolvedValue({
            id: 'partner-a',
            status: 'active',
            primary_domain: 'shop.example.com',
            domains: ['shop.example.com'],
        });
        const user = { id: PORTAL_USER_ID, email: 'user@example.com', status: 'active', email_verified_at: null };
        mockUserFindUnique.mockResolvedValue({ ...user, tenant_id: 'partner-b' });

        const body = { email: user.email };
        expect(await (await POST(makeReq(body, 'shop.example.com'))).json()).toEqual({ ok: true });
        expect(mockTokenCreate).not.toHaveBeenCalled();
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();

        mockUserFindUnique.mockResolvedValue({ ...user, tenant_id: 'partner-a' });
        mockTokenFindFirst.mockResolvedValue(null);
        expect(await (await POST(makeReq(body, 'shop.example.com'))).json()).toEqual({ ok: true });
        expect(mockSendVerificationEmail).toHaveBeenCalledWith(
            expect.objectContaining({ verifyUrl: expect.stringContaining(`${getAppUrl()}/verify-email?`) }),
        );
    });

    it('200 when already verified: NO token, NO email (silent noop)', async () => {
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            email: 'verified@llmroute.club',
            email_verified_at: new Date('2026-01-01T00:00:00Z'),
            status: 'active',
        });

        const res = await POST(makeReq({ email: 'verified@llmroute.club' }));
        const body = await res.json();

        expect(res.status).toBe(200);
        expect(body).toEqual({ ok: true });
        expect(mockTokenCreate).not.toHaveBeenCalled();
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
    });

    it("200 when email doesn't exist: NO token, NO email", async () => {
        mockUserFindUnique.mockResolvedValue(null);

        const res = await POST(makeReq({ email: 'ghost@llmroute.club' }));
        const body = await res.json();

        expect(res.status).toBe(200);
        expect(body).toEqual({ ok: true });
        expect(mockTokenFindFirst).not.toHaveBeenCalled();
        expect(mockTokenCreate).not.toHaveBeenCalled();
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
    });

    it('200 when banned: NO token, NO email', async () => {
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            email: 'banned@llmroute.club',
            email_verified_at: null,
            status: 'banned',
        });

        const res = await POST(makeReq({ email: 'banned@llmroute.club' }));

        expect(res.status).toBe(200);
        expect(mockTokenCreate).not.toHaveBeenCalled();
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
    });

    it('throttle: 2 calls in 1min window → 1 token, 1 email', async () => {
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            email: 'busy@llmroute.club',
            email_verified_at: null,
            status: 'active',
        });
        mockTokenFindFirst.mockResolvedValueOnce(null);
        mockTokenFindFirst.mockResolvedValueOnce({ id: 'tok-existing' });

        const res1 = await POST(makeReq({ email: 'busy@llmroute.club' }));
        const res2 = await POST(makeReq({ email: 'busy@llmroute.club' }));

        expect(res1.status).toBe(200);
        expect(res2.status).toBe(200);
        expect(mockTokenCreate).toHaveBeenCalledTimes(1);
        expect(mockSendVerificationEmail).toHaveBeenCalledTimes(1);
    });

    it('200 when SMTP fails: remove failed token for retry without disclosure', async () => {
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            email: 'smtpdown@llmroute.club',
            email_verified_at: null,
            status: 'active',
        });
        mockTokenFindFirst.mockResolvedValue(null);
        mockSendVerificationEmail.mockRejectedValue(new Error('SMTP unavailable'));
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const res = await POST(makeReq({ email: 'smtpdown@llmroute.club' }));

        expect(res.status).toBe(200);
        expect(mockTokenCreate).toHaveBeenCalledTimes(1);
        expect(mockTokenDelete).toHaveBeenCalledOnce();
        expect(warnSpy).toHaveBeenCalled();
        warnSpy.mockRestore();
    });

    it('400 when email malformed', async () => {
        const res = await POST(makeReq({ email: 'not-an-email' }));
        const body = await res.json();

        expect(res.status).toBe(400);
        expect(body.error).toBe('invalid_input');
        expect(mockUserFindUnique).not.toHaveBeenCalled();
    });

    it('400 when body is non-JSON', async () => {
        const res = await POST(makeReq('not json'));
        const body = await res.json();

        expect(res.status).toBe(400);
        expect(body.error).toBe('invalid_input');
    });
});

describe('resend delivery protections', () => {
    const email = 'person@example.com';
    const pending = {
        email,
        id: 'p1',
        token_hash: 'b'.repeat(64),
        tenant_id: 'partner-a',
        expires_at: new Date(Date.now() + 900000),
        verification_sent_at: new Date(Date.now() - 360000),
    };
    const host = 'shop.example.com';
    beforeEach(() => {
        mockUserFindUnique.mockResolvedValue(null);
        mockPendingFindUnique.mockResolvedValue(pending);
        mockResolveTenant.mockResolvedValue({
            id: 'partner-a',
            primary_domain: host,
            domains: [],
            status: 'active',
            signup_enabled: true,
        });
    });
    it('enforces the shared one-minute email cooldown at the exact boundary', async () => {
        mockPendingFindUnique.mockResolvedValue({
            ...pending,
            verification_sent_at: new Date(Date.now() - 59_999),
        });

        await POST(makeReq({ email }, host));
        expect(mockPendingUpdateMany).not.toHaveBeenCalled();
        expect(mailQuota.create).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1);
        mockPendingFindUnique.mockResolvedValue({
            ...pending,
            verification_sent_at: new Date(Date.now() - 60_000),
        });
        await POST(makeReq({ email }, host));
        expect(mockPendingUpdateMany).toHaveBeenCalledOnce();
        expect(mockSendVerificationEmail).toHaveBeenCalledOnce();
        expect(mailQuota.count).toHaveBeenCalledWith({
            where: { ip_hash: expect.any(String), sent_at: { gt: new Date(Date.now() - 3_600_000) } },
        });
    });
    it('keeps a pending partner signup on a verified bound origin', async () => {
        await POST(makeReq({ email }, host));
        expect(mockSendVerificationEmail).toHaveBeenCalledWith(
            expect.objectContaining({
                verifyUrl: expect.stringMatching(/^https:\/\/shop\.example\.com\/verify-email\?token=/),
            }),
        );
        expect(mailQuota.create).toHaveBeenCalledOnce();
    });
    it('does not rotate partner registrations from the platform or another partner', async () => {
        mockResolveTenant.mockResolvedValueOnce({ id: PLATFORM_TENANT_ID, status: 'active', signup_enabled: true });
        await POST(makeReq({ email }));
        mockPendingFindUnique.mockResolvedValue({ ...pending, tenant_id: 'partner-b' });
        await POST(makeReq({ email }, host));
        expect(mockPendingUpdateMany).not.toHaveBeenCalled();
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
    });
    it('honors both the shared mail cooldown and the IP quota, including after activation', async () => {
        mailQuota.findFirst.mockResolvedValueOnce({ id: 'prior-send' });
        await POST(makeReq({ email }, host));
        expect(mailQuota.findFirst).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { email_hash: expect.any(String), sent_at: { gt: new Date(Date.now() - 60_000) } },
            }),
        );
        mailQuota.count.mockResolvedValueOnce(10);
        await POST(makeReq({ email }, host));
        expect(mailQuota.count).toHaveBeenCalledWith({
            where: { ip_hash: expect.any(String), sent_at: { gt: new Date(Date.now() - 3_600_000) } },
        });
        expect(mockPendingUpdateMany).not.toHaveBeenCalled();
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
    });
    it('does not revive an expired registration when resend is requested', async () => {
        mockPendingFindUnique.mockResolvedValue({ ...pending, expires_at: new Date() });
        expect(await (await POST(makeReq({ email }, host))).json()).toEqual({ ok: true });
        expect(mockPendingUpdateMany).not.toHaveBeenCalled();
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
    });
    it('does not send if a concurrent confirmation already claimed the row', async () => {
        mockPendingUpdateMany.mockResolvedValueOnce({ count: 0 });
        await POST(makeReq({ email }, host));
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
        expect(mailQuota.create).not.toHaveBeenCalled();
    });
    it('keeps the previous link valid on failed delivery and releases quota', async () => {
        mockSendVerificationEmail.mockResolvedValueOnce({ accepted: [], rejected: [email] });
        const res = await POST(makeReq({ email }, host));
        expect(await res.json()).toEqual({ ok: true });
        expect(mockPendingUpdateMany).toHaveBeenLastCalledWith({
            where: { id: pending.id, token_hash: mockPendingUpdateMany.mock.calls[0][0].data.token_hash },
            data: {
                token_hash: pending.token_hash,
                verification_sent_at: pending.verification_sent_at,
                expires_at: pending.expires_at,
            },
        });
        expect(mailQuota.deleteMany).toHaveBeenLastCalledWith({ where: { id: 'event-1' } });
    });
});
