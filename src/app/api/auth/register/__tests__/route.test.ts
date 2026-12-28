import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mockUserFindUnique = vi.fn();
const mockPendingDeleteMany = vi.fn();
const mockPendingFindUnique = vi.fn();
const mockPendingCreate = vi.fn();
const mockCompare = vi.fn();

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
        user: { findUnique: (...args: unknown[]) => mockUserFindUnique(...args) },
        pendingCustomerRegistration: {
            deleteMany: (...args: unknown[]) => mockPendingDeleteMany(...args),
            findUnique: (...args: unknown[]) => mockPendingFindUnique(...args),
            create: (...args: unknown[]) => mockPendingCreate(...args),
        },
    },
}));

const mockResolveTenant = vi.fn();
vi.mock('@/lib/tenant/resolve', async (importActual) => ({
    ...(await importActual<typeof import('@/lib/tenant/resolve')>()),
    resolveTenantByHost: (...args: unknown[]) => mockResolveTenant(...args),
}));

const mockResolveInviteCode = vi.fn();
vi.mock('@/lib/reseller/register-helper', () => ({
    resolveInviteCode: (...args: unknown[]) => mockResolveInviteCode(...args),
}));

const mockGetDefaultCustomerTierGroup = vi.fn();
vi.mock('@/lib/partner/tiers', () => ({
    getDefaultCustomerTierGroup: (...args: unknown[]) => mockGetDefaultCustomerTierGroup(...args),
}));

const mockRecordAnalytics = vi.fn();
vi.mock('@/lib/analytics/recorder', () => ({ record: (...args: unknown[]) => mockRecordAnalytics(...args) }));

const mockVerifyTurnstile = vi.fn();
vi.mock('@/lib/auth/turnstile', () => ({ verifyTurnstileToken: (...args: unknown[]) => mockVerifyTurnstile(...args) }));

const mockHash = vi.fn();
vi.mock('bcryptjs', () => ({
    compare: (...args: unknown[]) => mockCompare(...args),
    hash: (...args: unknown[]) => mockHash(...args),
}));

const mockSendVerificationEmail = vi.fn();
vi.mock('@/lib/email/send', () => ({
    sendVerificationEmail: (...args: unknown[]) => mockSendVerificationEmail(...args),
}));

import { POST } from '../route';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';

function makeReq(body: unknown, host = 'llmroute.club', ip?: string): NextRequest {
    return new NextRequest('http://localhost/api/auth/register', {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'user-agent': 'register-test/1.0',
            host,
            ...(ip ? { 'x-real-ip': ip } : {}),
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    });
}

const validBody = {
    email: 'New@LLmRoute.club',
    password: 'goodpass123',
    human_token: 'valid-turnstile-response',
};

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('APP_URL', 'https://llmroute.club');
    mockCompare.mockResolvedValue(true);
    mockUserFindUnique.mockResolvedValue(null);
    mockPendingDeleteMany.mockResolvedValue({ count: 0 });
    mockPendingFindUnique.mockResolvedValue(null);
    mockPendingCreate.mockResolvedValue({ id: 'pending-1' });
    mailQuota.count.mockResolvedValue(0);
    mockResolveTenant.mockResolvedValue({ id: PLATFORM_TENANT_ID, status: 'active', signup_enabled: true });
    mockResolveInviteCode.mockResolvedValue({ kind: 'none' });
    mockGetDefaultCustomerTierGroup.mockResolvedValue({
        tenant_id: PLATFORM_TENANT_ID,
        key: 'gpt特惠分组',
        newapi_group: 'GPT-特惠反代',
    });
    mockRecordAnalytics.mockResolvedValue(undefined);
    mockVerifyTurnstile.mockResolvedValue({ ok: true });
    mockHash.mockResolvedValue('bcrypt-hashed-password');
    mockSendVerificationEmail.mockResolvedValue({ accepted: ['new@llmroute.club'], rejected: [] });
});

describe('POST /api/auth/register', () => {
    it('rejects malformed JSON before any other work', async () => {
        const response = await POST(makeReq('not json'));
        expect(response.status).toBe(400);
        expect((await response.json()).error).toBe('invalid_input');
        expect(mockVerifyTurnstile).not.toHaveBeenCalled();
    });

    it('requires a human challenge token on the platform site', async () => {
        const response = await POST(makeReq({ email: validBody.email, password: validBody.password }));
        expect(response.status).toBe(400);
        expect((await response.json()).error).toBe('human_verification_failed');
        expect(mockVerifyTurnstile).not.toHaveBeenCalled();
    });

    it('does not require or verify a human challenge on a partner site', async () => {
        const partnerTenantId = '11111111-2222-4333-8444-555555555555';
        mockResolveTenant.mockResolvedValue({
            id: partnerTenantId,
            status: 'active',
            signup_enabled: true,
            primary_domain: 'modelfree.cc',
            domains: [],
        });
        mockGetDefaultCustomerTierGroup.mockResolvedValue({
            tenant_id: partnerTenantId,
            key: 'partner-default',
            newapi_group: 'Partner Default',
        });

        const response = await POST(
            makeReq({ email: validBody.email, password: validBody.password, human_token: '' }, 'modelfree.cc'),
        );

        expect(response.status).toBe(200);
        expect(mockVerifyTurnstile).not.toHaveBeenCalled();
        expect(mockSendVerificationEmail).toHaveBeenCalledWith(
            expect.objectContaining({
                verifyUrl: expect.stringMatching(/^https:\/\/modelfree\.cc\/verify-email\?token=/),
            }),
        );
        expect(mockPendingCreate).toHaveBeenCalledWith({
            data: expect.objectContaining({ tenant_id: partnerTenantId }),
        });
    });

    it('limits registration verification emails to ten per IP per hour', async () => {
        mailQuota.count.mockResolvedValue(10);
        const response = await POST(makeReq(validBody, 'llmroute.club', '203.0.113.10'));
        expect(response.status).toBe(429);
        expect((await response.json()).error).toBe('registration_rate_limited');
        expect(mailQuota.count).toHaveBeenCalledWith({
            where: expect.objectContaining({
                ip_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
                sent_at: { gt: expect.any(Date) },
            }),
        });
        expect(mockPendingCreate).not.toHaveBeenCalled();
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
    });

    it('fails closed when Turnstile rejects or cannot be reached', async () => {
        mockVerifyTurnstile.mockResolvedValueOnce({ ok: false, reason: 'invalid' });
        const rejected = await POST(makeReq(validBody));
        expect(rejected.status).toBe(400);
        expect((await rejected.json()).error).toBe('human_verification_failed');
        expect(mockUserFindUnique).not.toHaveBeenCalled();

        mockVerifyTurnstile.mockResolvedValueOnce({ ok: false, reason: 'unavailable' });
        const unavailable = await POST(makeReq(validBody));
        expect(unavailable.status).toBe(503);
        expect((await unavailable.json()).error).toBe('human_verification_unavailable');
    });

    it('stores only a pending registration and sends a 5-minute verification link', async () => {
        const response = await POST(makeReq({ ...validBody, nickname: 'New Customer' }));
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body).toEqual({ verification_required: true, email: 'new@llmroute.club' });
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(mockVerifyTurnstile).toHaveBeenCalledWith('valid-turnstile-response', null, 'llmroute.club');
        expect(mockUserFindUnique).toHaveBeenCalledWith({
            where: { email: 'new@llmroute.club' },
            select: { id: true },
        });
        expect(mockPendingCreate).toHaveBeenCalledWith({
            data: expect.objectContaining({
                email: 'new@llmroute.club',
                password_hash: 'bcrypt-hashed-password',
                nickname: 'New Customer',
                tenant_id: PLATFORM_TENANT_ID,
                token_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
                expires_at: expect.any(Date),
                signup_ua: 'register-test/1.0',
            }),
        });
        const { expires_at, verification_sent_at } = mockPendingCreate.mock.calls[0][0].data;
        expect(expires_at.getTime() - verification_sent_at.getTime()).toBe(300_000);
        expect(mockSendVerificationEmail).toHaveBeenCalledWith(
            expect.objectContaining({
                to: 'new@llmroute.club',
                verifyUrl: expect.stringMatching(/\/verify-email\?token=[a-f0-9]{64}$/),
                expiresInMinutes: 5,
            }),
        );
        expect(JSON.stringify(body)).not.toContain('password');
    });

    it('does not overwrite or resend an already pending email from a second signup attempt', async () => {
        mockPendingFindUnique.mockResolvedValue({
            id: 'pending-existing',
            tenant_id: PLATFORM_TENANT_ID,
            password_hash: 'original-hash',
        });
        const response = await POST(makeReq(validBody));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            verification_required: true,
            email: 'new@llmroute.club',
            already_pending: true,
        });
        expect(mockPendingCreate).not.toHaveBeenCalled();
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
    });

    it('rejects an email that already has a real account', async () => {
        mockUserFindUnique.mockResolvedValue({ id: 'existing-user' });
        const response = await POST(makeReq(validBody));
        expect(response.status).toBe(409);
        expect((await response.json()).error).toBe('email_already_registered');
        expect(mockPendingCreate).not.toHaveBeenCalled();
    });

    it('keeps inviter attribution on the pending row for assignment only after verification', async () => {
        mockResolveInviteCode.mockResolvedValue({
            kind: 'reseller',
            inviter_code_id: 'code-id',
            inviter_reseller_id: 'reseller-id',
            attribution_expires_at: new Date('2027-01-01T00:00:00Z'),
        });
        const response = await POST(makeReq({ ...validBody, invite_code: 'REFCODE' }));
        expect(response.status).toBe(200);
        expect(mockPendingCreate.mock.calls[0][0].data).toMatchObject({
            inviter_code_id: 'code-id',
            inviter_reseller_id: 'reseller-id',
        });
        expect(mockRecordAnalytics).not.toHaveBeenCalled();
    });

    it('rejects invalid invite codes without creating a pending record', async () => {
        mockResolveInviteCode.mockResolvedValue({ kind: 'invalid' });
        const response = await POST(makeReq({ ...validBody, invite_code: 'bad-code' }));
        expect(response.status).toBe(400);
        expect((await response.json()).error).toBe('invalid_invite_code');
        expect(mockPendingCreate).not.toHaveBeenCalled();
    });

    it('does not accept signups for a disabled tenant', async () => {
        mockResolveTenant.mockResolvedValue({ id: PLATFORM_TENANT_ID, status: 'active', signup_enabled: false });
        const response = await POST(makeReq(validBody));
        expect(response.status).toBe(403);
        expect((await response.json()).error).toBe('signup_disabled');
        expect(mockPendingCreate).not.toHaveBeenCalled();
    });

    it('does not create a pending record when the tenant has no default tier', async () => {
        mockGetDefaultCustomerTierGroup.mockResolvedValue(null);
        const response = await POST(makeReq(validBody));
        expect(response.status).toBe(403);
        expect((await response.json()).error).toBe('signup_unavailable');
        expect(mockPendingCreate).not.toHaveBeenCalled();
    });

    it('releases the new pending row and quota for immediate retry when SMTP fails', async () => {
        mockSendVerificationEmail.mockRejectedValue(new Error('SMTP unavailable'));
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const response = await POST(makeReq(validBody));
        expect(response.status).toBe(503);
        expect((await response.json()).error).toBe('verification_delivery_failed');
        expect(mockPendingCreate).toHaveBeenCalledOnce();
        expect(mockPendingDeleteMany).toHaveBeenLastCalledWith({
            where: { id: 'pending-1', token_hash: mockPendingCreate.mock.calls[0][0].data.token_hash },
        });
        expect(mailQuota.deleteMany).toHaveBeenLastCalledWith({ where: { id: 'event-1' } });
        expect(warnSpy).toHaveBeenCalled();
        warnSpy.mockRestore();
    });
});

describe('registration input and attribution', () => {
    it.each([{ password: 'short' }, { email: 'invalid' }])('rejects invalid input %j before sending', async (extra) => {
        expect((await POST(makeReq({ ...validBody, ...extra }))).status).toBe(400);
        expect(mockPendingCreate).not.toHaveBeenCalled();
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
    });

    it('rejects unbound platform fallback domains before issuing a message', async () => {
        expect((await POST(makeReq(validBody, 'unbound.example.com'))).status).toBe(403);
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
    });

    it('does not tell someone to confirm another signup with different credentials', async () => {
        mockPendingFindUnique.mockResolvedValue({ tenant_id: PLATFORM_TENANT_ID, password_hash: 'first-hash' });
        mockCompare.mockResolvedValue(false);
        const res = await POST(makeReq(validBody));
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('registration_pending_conflict');
        expect(mockPendingCreate).not.toHaveBeenCalled();
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
    });

    it('preserves the original typed invite code; automatic referral attribution stays separate', async () => {
        mockResolveInviteCode.mockResolvedValue({ kind: 'env_invite_code', invite_code: 'bonus' });
        await POST(makeReq({ ...validBody, invite_code: '  bonus  ' }));
        expect(mockResolveInviteCode).toHaveBeenCalledWith(expect.objectContaining({ typedCode: 'bonus' }));
        expect(mockPendingCreate.mock.calls[0][0].data).toMatchObject({ invite_code: 'bonus', inviter_code_id: null });
    });

    it('accepts whitespace or paused referrals without attribution', async () => {
        await POST(makeReq({ ...validBody, invite_code: '  ' }));
        expect(mockResolveInviteCode).toHaveBeenCalledWith(expect.objectContaining({ typedCode: undefined }));
        expect(mockPendingCreate.mock.calls[0][0].data).toMatchObject({
            invite_code: null,
            inviter_code_id: null,
            inviter_reseller_id: null,
        });
    });
});
