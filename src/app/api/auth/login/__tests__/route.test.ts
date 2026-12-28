import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// ── mocks ──

const mockUserFindUnique = vi.fn();
const mockUserUpdate = vi.fn();
const mockVerificationFindFirst = vi.fn();
const mockVerificationCreate = vi.fn();
const mockTenantFindMany = vi.fn();
const mockTenantFindUnique = vi.fn();
const mockPending = vi.fn();
const mockVerifyTurnstile = vi.fn();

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
            update: (...args: unknown[]) => mockUserUpdate(...args),
        },
        emailVerificationToken: {
            findFirst: (...args: unknown[]) => mockVerificationFindFirst(...args),
            create: (...args: unknown[]) => mockVerificationCreate(...args),
        },
        pendingCustomerRegistration: { findUnique: (...args: unknown[]) => mockPending(...args) },
        tenant: {
            findMany: (...args: unknown[]) => mockTenantFindMany(...args),
            findUnique: (...args: unknown[]) => mockTenantFindUnique(...args),
        },
    },
}));

vi.mock('@/lib/auth/turnstile', () => ({
    verifyTurnstileToken: (...args: unknown[]) => mockVerifyTurnstile(...args),
}));

const mockSendVerificationEmail = vi.fn();
vi.mock('@/lib/email/send', () => ({
    sendVerificationEmail: (...args: unknown[]) => mockSendVerificationEmail(...args),
}));

const mockCompare = vi.fn();
vi.mock('bcryptjs', () => ({
    compare: (...args: unknown[]) => mockCompare(...args),
}));

// session.ts uses real signSession; .env from vitest setup provides
// PORTAL_JWT_SECRET so no need to mock.

import { POST } from '../route';

function makeReq(body: unknown, headers: Record<string, string> = {}): NextRequest {
    return new NextRequest('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', host: 'llmroute.club', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    });
}

const PORTAL_USER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

beforeEach(() => {
    vi.clearAllMocks();
    // last_login_at update is fire-and-forget; default to resolving so the
    // promise doesn't dangle as unhandled rejection across tests.
    mockUserUpdate.mockResolvedValue({});
    mockVerificationFindFirst.mockResolvedValue(null);
    mockVerificationCreate.mockResolvedValue({ id: 'verification-token' });
    mockSendVerificationEmail.mockResolvedValue({ accepted: ['customer@example.com'], rejected: [] });
    mockTenantFindMany.mockResolvedValue([]);
    mockTenantFindUnique.mockResolvedValue(null);
    mockVerifyTurnstile.mockResolvedValue({ ok: true });
    mockPending.mockResolvedValue(null);
    vi.stubEnv('APP_URL', 'https://llmroute.club');
});

describe('POST /api/auth/login', () => {
    it('issues a host-only session on the matching active partner domain', async () => {
        vi.stubEnv('BRAND_COOKIE_DOMAIN', '.llmroute.club');
        try {
            mockTenantFindMany.mockResolvedValue([{ id: 'partner-a', status: 'active' }]);
            mockUserFindUnique.mockResolvedValue({
                id: PORTAL_USER_ID,
                tenant_id: 'partner-a',
                password_hash: '$2a$12$realhashstoredinDB',
                email_verified: true,
                status: 'active',
                session_token_version: 1,
                keys: [],
            });
            mockCompare.mockResolvedValue(true);
            const response = await POST(
                makeReq(
                    { email: 'customer@example.com', password: 'password' },
                    { host: 'partner.example.com', 'x-forwarded-proto': 'https' },
                ),
            );
            expect(response.status).toBe(200);
            const cookie = response.headers.get('set-cookie');
            expect(cookie).toContain('silkroad_session=');
            expect(cookie).toContain('Secure');
            expect(cookie).not.toContain('Domain=');
            expect(mockVerifyTurnstile).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('rejects valid credentials belonging to another tenant on a partner domain', async () => {
        mockTenantFindMany.mockResolvedValue([{ id: 'partner-a', status: 'active' }]);
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            tenant_id: 'partner-b',
            password_hash: '$2a$12$realhashstoredinDB',
            email_verified: true,
            status: 'active',
            keys: [],
        });
        mockCompare.mockResolvedValue(true);
        const response = await POST(
            makeReq({ email: 'customer@example.com', password: 'password' }, { host: 'partner.example.com' }),
        );
        expect(response.status).toBe(401);
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(mockUserUpdate).not.toHaveBeenCalled();
    });

    it('200 + cookie + apiKey when credentials match', async () => {
        // Capture the version together with the hash, before comparing the password.
        mockUserFindUnique.mockImplementation(() => {
            return Promise.resolve({
                id: PORTAL_USER_ID,
                email: 'happy@llmroute.club',
                password_hash: '$2a$12$realhashstoredinDB',
                nickname: 'Happy',
                email_verified: true,
                locale: 'zh-CN',
                status: 'active',
                newapi_user_id: 8,
                newapi_username: 'c-aaaaaaaa',
                session_token_version: 1,
                keys: [
                    {
                        id: 'kkkkkkkk-1111-4222-8333-444444444444',
                        newapi_token_value: 'sk-test-real-token-abc123',
                        status: 'active',
                    },
                ],
            });
        });
        mockCompare.mockResolvedValue(true);

        const res = await POST(
            makeReq({ email: 'Happy@LLmRoute.club', password: 'goodpass123', human_token: 'valid-login-token' }),
        );
        const body = await res.json();

        expect(res.status).toBe(200);
        expect(mockUserFindUnique).toHaveBeenCalledOnce();
        // findUnique called with normalized (lowercased + trimmed) email
        expect(mockUserFindUnique).toHaveBeenCalledWith(
            expect.objectContaining({ where: { email: 'happy@llmroute.club' } }),
        );
        expect(mockCompare).toHaveBeenCalledTimes(1);
        expect(mockCompare).toHaveBeenCalledWith('goodpass123', '$2a$12$realhashstoredinDB');

        // shape: { user, apiKey }
        expect(body.user.id).toBe(PORTAL_USER_ID);
        expect(body.user.email).toBe('happy@llmroute.club');
        expect(body.user.newapi_user_id).toBe(8);
        expect(body.apiKey).toBe('sk-test-real-token-abc123');

        // session cookie set
        expect(res.headers.get('set-cookie')).toContain('silkroad_session=');

        // never leaks password_hash or anything secret
        const bodyStr = JSON.stringify(body);
        expect(bodyStr).not.toMatch(/password/);
        expect(bodyStr).not.toMatch(/access_token/);

        // last_login_at touched (W5 D4: last_login_ip too — null in this
        // test because the mock NextRequest doesn't set proxy headers)
        expect(mockUserUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: PORTAL_USER_ID },
                data: expect.objectContaining({
                    last_login_at: expect.any(Date),
                    last_login_ip: null,
                }),
            }),
        );
    });

    it('rejects a missing host before attempting to authenticate', async () => {
        const req = makeReq({ email: 'customer@example.com', password: 'password' });
        req.headers.delete('host');
        const response = await POST(req);
        expect(response.status).toBe(400);
        expect(mockUserFindUnique).not.toHaveBeenCalled();
        expect(mockVerifyTurnstile).not.toHaveBeenCalled();
        expect(response.headers.get('set-cookie')).toBeNull();
    });

    it('requires a Turnstile challenge before password lookup on the platform host', async () => {
        const response = await POST(
            makeReq({ email: 'customer@example.com', password: 'password' }, { host: 'llmroute.club' }),
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'human_verification_failed' });
        expect(mockVerifyTurnstile).not.toHaveBeenCalled();
        expect(mockUserFindUnique).not.toHaveBeenCalled();
    });

    it('validates the login action on the platform host before authenticating', async () => {
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            email: 'happy@llmroute.club',
            password_hash: '$2a$12$realhashstoredinDB',
            email_verified: true,
            status: 'active',
            session_token_version: 1,
            keys: [],
        });
        mockCompare.mockResolvedValue(true);

        const response = await POST(
            makeReq(
                { email: 'happy@llmroute.club', password: 'goodpass123', human_token: 'valid-login-token' },
                { host: 'llmroute.club:443', 'x-forwarded-for': '203.0.113.7' },
            ),
        );

        expect(response.status).toBe(200);
        expect(mockVerifyTurnstile).toHaveBeenCalledWith('valid-login-token', '203.0.113.7', 'llmroute.club', 'login');
    });

    it.each([
        [{ ok: false, reason: 'invalid' }, 400, 'human_verification_failed'],
        [{ ok: false, reason: 'unavailable' }, 503, 'human_verification_unavailable'],
        [{ ok: false, reason: 'not_configured' }, 503, 'human_verification_unavailable'],
    ] as const)('fails closed when platform Turnstile verification returns %j', async (result, status, error) => {
        mockVerifyTurnstile.mockResolvedValue(result);
        const response = await POST(
            makeReq(
                { email: 'customer@example.com', password: 'password', human_token: 'invalid-token' },
                { host: 'llmroute.club' },
            ),
        );
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual({ error });
        expect(mockUserFindUnique).not.toHaveBeenCalled();
    });

    it('allows retry with a fresh challenge after a token expires, without sending mail twice', async () => {
        const credentials = { email: 'legacy@llmroute.club', password: 'password' };
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            email: credentials.email,
            password_hash: 'hash',
            email_verified: false,
            status: 'active',
            keys: [],
        });
        mockCompare.mockResolvedValue(true);
        mockVerifyTurnstile.mockResolvedValueOnce({ ok: false, reason: 'invalid' });
        const expired = await POST(makeReq({ ...credentials, human_token: 'expired' }));
        expect(expired.status).toBe(400);
        expect(expired.headers.get('set-cookie')).toBeNull();
        expect(mockCompare).not.toHaveBeenCalled();
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();

        const retry = await POST(makeReq({ ...credentials, human_token: 'fresh' }));
        expect(retry.status).toBe(403);
        expect(await retry.json()).toMatchObject({ error: 'email_not_verified' });
        expect(mockVerifyTurnstile).toHaveBeenLastCalledWith('fresh', null, 'llmroute.club', 'login');
        expect(mockSendVerificationEmail).toHaveBeenCalledOnce();
        expect(retry.headers.get('set-cookie')).toBeNull();
    });

    it('writes last_login_ip from x-forwarded-for on success (W5 D4)', async () => {
        // Same happy-path mock setup as the prior test, just adding a
        // proxy header to verify the IP makes it into the prisma update.
        mockUserFindUnique.mockImplementation((args: { where: { email?: string; id?: string } }) => {
            if (args.where.id === PORTAL_USER_ID) {
                return Promise.resolve({ session_token_version: 1 });
            }
            return Promise.resolve({
                id: PORTAL_USER_ID,
                email: 'happy@llmroute.club',
                password_hash: '$2a$12$realhashstoredinDB',
                nickname: 'Happy',
                email_verified: true,
                locale: 'zh-CN',
                status: 'active',
                newapi_user_id: 8,
                newapi_username: 'c-aaaaaaaa',
                session_token_version: 1,
                keys: [],
            });
        });
        mockCompare.mockResolvedValue(true);

        const req = makeReq(
            { email: 'happy@llmroute.club', password: 'goodpass123', human_token: 'valid-login-token' },
            { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' },
        );
        await POST(req);

        expect(mockUserUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    last_login_at: expect.any(Date),
                    last_login_ip: '203.0.113.7',
                }),
            }),
        );
    });

    it('blocks a correct password until the legacy account verifies its email', async () => {
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            email: 'legacy@llmroute.club',
            password_hash: '$2a$12$realhashstoredinDB',
            email_verified: false,
            status: 'active',
            keys: [],
        });
        mockCompare.mockResolvedValue(true);

        const response = await POST(
            makeReq({ email: 'legacy@llmroute.club', password: 'correct-password', human_token: 'valid-login-token' }),
        );
        const body = await response.json();

        expect(response.status).toBe(403);
        expect(body.error).toBe('email_not_verified');
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(mockVerificationCreate).toHaveBeenCalledOnce();
        expect(mockSendVerificationEmail).toHaveBeenCalledWith(
            expect.objectContaining({
                to: 'legacy@llmroute.club',
                expiresInMinutes: 5,
                verifyUrl: expect.stringContaining('/verify-email?token='),
            }),
        );
        expect(mockUserUpdate).not.toHaveBeenCalled();
    });

    it('401 when password wrong (no Set-Cookie, no last_login_at update)', async () => {
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            email: 'wrongpass@llmroute.club',
            password_hash: '$2a$12$realhashstoredinDB',
            status: 'active',
            keys: [],
        });
        mockCompare.mockResolvedValue(false);

        const res = await POST(
            makeReq({ email: 'wrongpass@llmroute.club', password: 'badguess', human_token: 'valid-login-token' }),
        );
        const body = await res.json();

        expect(res.status).toBe(401);
        expect(body.error).toBe('invalid_credentials');
        expect(mockCompare).toHaveBeenCalledTimes(1);
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(mockUserUpdate).not.toHaveBeenCalled();
    });

    it('401 when email does not exist; bcrypt.compare still ran once (timing defense)', async () => {
        mockUserFindUnique.mockResolvedValue(null);
        mockCompare.mockResolvedValue(false);

        const res = await POST(
            makeReq({ email: 'ghost@llmroute.club', password: 'whatever', human_token: 'valid-login-token' }),
        );
        const body = await res.json();

        expect(res.status).toBe(401);
        expect(body.error).toBe('invalid_credentials');
        // critical: compare still ran exactly once even though user is null,
        // so attackers can't time-distinguish "user exists" from "user doesn't".
        expect(mockCompare).toHaveBeenCalledTimes(1);
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(mockUserUpdate).not.toHaveBeenCalled();
    });

    it('401 when account is disabled (no Set-Cookie even with right password)', async () => {
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            email: 'banned@llmroute.club',
            password_hash: '$2a$12$realhashstoredinDB',
            status: 'banned',
            keys: [],
        });
        mockCompare.mockResolvedValue(true); // password is right but account is banned

        const res = await POST(
            makeReq({ email: 'banned@llmroute.club', password: 'rightpass', human_token: 'valid-login-token' }),
        );
        const body = await res.json();

        expect(res.status).toBe(401);
        expect(body.error).toBe('invalid_credentials');
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(mockUserUpdate).not.toHaveBeenCalled();
    });

    it('400 when body has malformed email', async () => {
        const res = await POST(
            makeReq({ email: 'not-an-email', password: 'goodpass123', human_token: 'valid-login-token' }),
        );
        const body = await res.json();

        expect(res.status).toBe(400);
        expect(body.error).toBe('invalid_input');
        expect(body.issues.email).toBeDefined();
        expect(mockUserFindUnique).not.toHaveBeenCalled();
        expect(mockCompare).not.toHaveBeenCalled();
    });

    it('400 when body is non-JSON', async () => {
        const res = await POST(makeReq('not json'));
        const body = await res.json();

        expect(res.status).toBe(400);
        expect(body.error).toBe('invalid_input');
        expect(mockUserFindUnique).not.toHaveBeenCalled();
    });
});

describe('verification policy on fresh password logins', () => {
    const body = { email: 'legacy@example.com', password: 'correct-password', human_token: 'valid-login-token' };
    const staff = {
        id: PORTAL_USER_ID,
        email: body.email,
        role: 'staff',
        status: 'active',
        tenant_id: 'partner-a',
        password_hash: 'hash',
        email_verified: false,
        session_token_version: 2,
        keys: [],
    };

    it('keeps the existing login policy only for the owner of their own partner tenant', async () => {
        mockUserFindUnique.mockResolvedValue({ ...staff, owned_partner_tenant: { id: 'partner-a' } });
        mockCompare.mockResolvedValue(true);
        const res = await POST(makeReq(body));
        expect(res.status).toBe(200);
        expect(res.headers.get('set-cookie')).toContain('silkroad_session=');
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
        expect(mockUserFindUnique).toHaveBeenCalledWith(
            expect.objectContaining({
                include: expect.objectContaining({ owned_partner_tenant: { select: { id: true } } }),
            }),
        );
    });

    it.each([null, { id: 'partner-b' }])(
        'requires verification for staff without matching ownership: %j',
        async (owner) => {
            mockUserFindUnique.mockResolvedValue({ ...staff, owned_partner_tenant: owner });
            mockCompare.mockResolvedValue(true);
            const res = await POST(makeReq(body));
            expect(res.status).toBe(403);
            expect(res.headers.get('set-cookie')).toBeNull();
            expect(mockSendVerificationEmail).toHaveBeenCalledOnce();
        },
    );

    it('never sends mail on a bad password even for a real unverified account', async () => {
        mockUserFindUnique.mockResolvedValue(staff);
        mockCompare.mockResolvedValue(false);
        expect((await POST(makeReq(body))).status).toBe(401);
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
    });

    it('keeps the login blocked and reports the shared hourly limit', async () => {
        mockUserFindUnique.mockResolvedValue(staff);
        mockCompare.mockResolvedValue(true);
        mailQuota.count.mockResolvedValueOnce(10);
        const res = await POST(makeReq(body, { 'x-real-ip': '203.0.113.1' }));
        expect(await res.json()).toMatchObject({ error: 'email_not_verified', delivery: 'rate_limited' });
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(mockSendVerificationEmail).not.toHaveBeenCalled();
    });

    it.each([
        [true, 'partner-a', 60000, 403],
        [false, 'partner-a', 60000, 401],
        [true, 'partner-b', 60000, 401],
        [true, 'partner-a', -1, 401],
    ] as const)(
        'offers resend only for the correct pending password on its own active site %s %s %d',
        async (ok, tenant, ttl, status) => {
            mockUserFindUnique.mockResolvedValue(null);
            mockTenantFindMany.mockResolvedValue([
                {
                    id: 'partner-a',
                    primary_domain: 'shop.example.org',
                    domains: [],
                    signup_enabled: true,
                    status: 'active',
                },
            ]);
            mockPending.mockResolvedValue({
                tenant_id: tenant,
                password_hash: 'pending-hash',
                expires_at: new Date(Date.now() + ttl),
            });
            mockCompare.mockResolvedValue(ok);
            const res = await POST(makeReq(body, { host: 'shop.example.org' }));
            expect(mockCompare).toHaveBeenCalledWith(body.password, 'pending-hash');
            expect(res.status).toBe(status);
            expect((await res.json()).error).toBe(status === 403 ? 'email_not_verified' : 'invalid_credentials');
            expect(res.headers.get('set-cookie')).toBeNull();
            expect(mockSendVerificationEmail).not.toHaveBeenCalled();
        },
    );
});
