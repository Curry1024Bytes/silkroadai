import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sealSignup, readSignup, SIGNUP_COOKIE } from '@/lib/auth/oauth/pending-signup';
import { POST } from '../route';

const mocks = vi.hoisted(() => ({ tenant: vi.fn(), create: vi.fn() }));
vi.mock('@/lib/tenant/resolve', () => ({ resolveTenantByHost: mocks.tenant }));
vi.mock('@/lib/auth/oauth/account-link', () => ({ createOAuthUserWithPassword: mocks.create }));
vi.mock('@/lib/db', () => ({ prisma: {} }));
const identity = { provider: 'github', providerAccountId: '123', email: 'test@example.com' };
const tenant = { id: 'tenant-a', status: 'active', signup_enabled: true };
let sealed: string;
let signupId: string;
function request(cookie = sealed, fields = {}, origin = 'https://app.test') {
    return new NextRequest('http://internal/api/auth/oauth/complete', {
        method: 'POST',
        headers: {
            host: 'app.test',
            origin,
            'content-type': 'application/json',
            cookie: `__Host-${SIGNUP_COOKIE}=${cookie}`,
        },
        body: JSON.stringify({ newPassword: 'my-password', confirmPassword: 'my-password', signupId, ...fields }),
    });
}
beforeEach(async () => {
    vi.stubEnv('PORTAL_HOST_ONLY_COOKIES', 'true');
    vi.resetAllMocks();
    mocks.tenant.mockResolvedValue(tenant);
    sealed = await sealSignup(identity, tenant.id);
    signupId = (await readSignup(sealed))!.jti;
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
});

describe('OAuth signup completion', () => {
    it('does not permit tampering, expiry or using a different tab’s identity', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        for (const cookie of ['', 'invalid', sealed + 'a', await sealSignup(identity, tenant.id)]) {
            expect((await POST(request(cookie))).status).toBe(401);
        }
        vi.setSystemTime(Date.now() + 601000);
        expect((await POST(request())).status).toBe(401);
        expect(mocks.create).not.toHaveBeenCalled();
    });
    it('checks tenant ownership and signup status again on completion', async () => {
        for (const patch of [{ status: 'disabled' }, { signup_enabled: false }, { id: 'tenant-b' }]) {
            mocks.tenant.mockResolvedValueOnce({ ...tenant, ...patch });
            expect((await POST(request())).status).toBe(403);
        }
        expect(mocks.create).not.toHaveBeenCalled();
    });
    it('refuses cross-origin requests, mismatched passwords and client-supplied email or provider', async () => {
        expect((await POST(request(sealed, {}, 'https://evil.test'))).status).toBe(403);
        for (const fields of [
            { confirmPassword: 'something-else' },
            { email: 'attacker@test.com' },
            { provider: 'google' },
        ]) {
            expect((await POST(request(sealed, fields))).status).toBe(400);
        }
        expect(mocks.create).not.toHaveBeenCalled();
    });
    it('does not log in when a conflicting registration won the race', async () => {
        mocks.create.mockResolvedValue({ ok: false, error: 'link_conflict' });
        const res = await POST(request());
        expect(res.status).toBe(409);
        expect(res.headers.get('set-cookie')).toBeNull();
    });
});
