import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// ── mocks ──

const mockUserFindUnique = vi.fn();
const mockUserUpdate = vi.fn();
const mockTenantFindFirst = vi.fn();

vi.mock('@/lib/db', () => ({
    prisma: {
        user: {
            findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
            update: (...args: unknown[]) => mockUserUpdate(...args),
        },
        tenant: { findFirst: (...args: unknown[]) => mockTenantFindFirst(...args) },
    },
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
        headers: { 'content-type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    });
}

const PORTAL_USER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

beforeEach(() => {
    vi.clearAllMocks();
    // last_login_at update is fire-and-forget; default to resolving so the
    // promise doesn't dangle as unhandled rejection across tests.
    mockUserUpdate.mockResolvedValue({});
    mockTenantFindFirst.mockResolvedValue(null);
});

describe('POST /api/auth/login', () => {
    it('issues a host-only session on the matching active partner domain', async () => {
        vi.stubEnv('BRAND_COOKIE_DOMAIN', '.llmroute.club');
        try {
            mockTenantFindFirst.mockResolvedValue({ id: 'partner-a', status: 'active' });
            mockUserFindUnique.mockResolvedValue({
                id: PORTAL_USER_ID,
                tenant_id: 'partner-a',
                password_hash: '$2a$12$realhashstoredinDB',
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
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('rejects valid credentials belonging to another tenant on a partner domain', async () => {
        mockTenantFindFirst.mockResolvedValue({ id: 'partner-a', status: 'active' });
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            tenant_id: 'partner-b',
            password_hash: '$2a$12$realhashstoredinDB',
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
        // findUnique gets called twice in this flow: once by the route
        // (where: { email }, include: { keys }) → user with keys, and once by
        // session.ts:signSession (where: { id }, select: { session_token_version })
        // → just the version field. Branch the mock so both callers get a
        // shape that matches their query.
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

        const res = await POST(makeReq({ email: 'Happy@LLmRoute.club', password: 'goodpass123' }));
        const body = await res.json();

        expect(res.status).toBe(200);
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

        const req = new NextRequest('http://localhost/api/auth/login', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-forwarded-for': '203.0.113.7, 10.0.0.1',
            },
            body: JSON.stringify({ email: 'happy@llmroute.club', password: 'goodpass123' }),
        });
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

    it('401 when password wrong (no Set-Cookie, no last_login_at update)', async () => {
        mockUserFindUnique.mockResolvedValue({
            id: PORTAL_USER_ID,
            email: 'wrongpass@llmroute.club',
            password_hash: '$2a$12$realhashstoredinDB',
            status: 'active',
            keys: [],
        });
        mockCompare.mockResolvedValue(false);

        const res = await POST(makeReq({ email: 'wrongpass@llmroute.club', password: 'badguess' }));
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

        const res = await POST(makeReq({ email: 'ghost@llmroute.club', password: 'whatever' }));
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

        const res = await POST(makeReq({ email: 'banned@llmroute.club', password: 'rightpass' }));
        const body = await res.json();

        expect(res.status).toBe(401);
        expect(body.error).toBe('invalid_credentials');
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(mockUserUpdate).not.toHaveBeenCalled();
    });

    it('400 when body has malformed email', async () => {
        const res = await POST(makeReq({ email: 'not-an-email', password: 'goodpass123' }));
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
