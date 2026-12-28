import { compare, hash } from 'bcryptjs';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signSession, verifySession } from '@/lib/auth/jwt';
import { getCurrentUser } from '@/lib/auth/session';
import { POST } from '../route';
import { POST as login } from '../../login/route';

const mocks = vi.hoisted(() => ({
    user: vi.fn(),
    write: vi.fn(),
    invalidate: vi.fn(),
    tenant: vi.fn(),
    turnstile: vi.fn(async () => ({ ok: true as const })),
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        user: { findUnique: mocks.user, update: async () => ({}) },
        tenant: { findMany: mocks.tenant },
        $transaction: (run: (tx: unknown) => Promise<unknown>) =>
            run({ user: { updateMany: mocks.write }, passwordResetToken: { updateMany: mocks.invalidate } }),
    },
}));
vi.mock('@/lib/auth/turnstile', () => ({ verifyTurnstileToken: mocks.turnstile }));

const email = 'example@test.com';
const passwords = { email, newPassword: 'new-pass-123', confirmPassword: 'new-pass-123' };
const account = {
    id: 'u-1',
    email,
    email_verified: true,
    session_token_version: 7,
    password_hash: null,
    status: 'active',
    keys: [],
};
function req(session: string, body: unknown = passwords, extra: Record<string, string> = {}) {
    return new NextRequest('http://internal/api/auth/password', {
        method: 'POST',
        headers: {
            host: 'app.test',
            origin: 'https://app.test',
            'content-type': 'application/json',
            cookie: `silkroad_session=${session}`,
            ...extra,
        },
        body: JSON.stringify(body),
    });
}

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('PORTAL_HOST_ONLY_COOKIES', 'false');
    mocks.tenant.mockResolvedValue([]);
    mocks.user.mockResolvedValue(account);
    mocks.write.mockResolvedValue({ count: 1 });
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
});

describe('password settings', () => {
    it.each(['github', 'google'] as const)(
        'lets a recently authenticated %s user add a password and sign in with it',
        async (provider) => {
            const original = await signSession(account.id, 7, provider);
            const res = await POST(req(original));
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ ok: true });
            const { data, where } = mocks.write.mock.calls[0][0];
            expect(where).toMatchObject({
                id: account.id,
                status: 'active',
                session_token_version: 7,
                password_hash: null,
                email_verified: true,
                oauth_accounts: { some: { provider } },
            });
            expect(data.session_token_version).toEqual({ increment: 1 });
            expect(await compare(passwords.newPassword, data.password_hash)).toBe(true);
            expect(mocks.invalidate).toHaveBeenCalledWith({
                where: { user_id: account.id, used_at: null },
                data: { used_at: expect.any(Date) },
            });
            const session = res.cookies.get('silkroad_session')!.value;
            mocks.user.mockResolvedValue({ ...account, session_token_version: 8, password_hash: data.password_hash });
            expect(await getCurrentUser(req(original))).toBeNull();
            expect(await getCurrentUser(req(session))).toMatchObject({ id: account.id });
            const loggedIn = await login(
                req('', { email, password: passwords.newPassword, human_token: 'valid-token' }),
            );
            expect(loggedIn.status).toBe(200);
            expect(await verifySession(loggedIn.cookies.get('silkroad_session')!.value)).toEqual({
                userId: account.id,
                tokenVersion: 8,
            });
        },
    );

    it('requires the current password even after an OAuth login and issues a new host-only session', async () => {
        mocks.user.mockResolvedValue({ ...account, password_hash: await hash('old-password', 4) });
        vi.stubEnv('PORTAL_HOST_ONLY_COOKIES', 'true');
        const session = await signSession(account.id, 7, 'github');
        const headers = { cookie: `__Host-silkroad_session=${session}` };
        for (const currentPassword of [undefined, 'wrong-password']) {
            const res = await POST(req(session, { ...passwords, currentPassword }, headers));
            expect(await res.json()).toEqual({ error: 'wrong_password' });
        }
        expect(mocks.write).not.toHaveBeenCalled();
        const res = await POST(req(session, { ...passwords, currentPassword: 'old-password' }, headers));
        expect(res.status).toBe(200);
        expect(res.cookies.get('__Host-silkroad_session')).toMatchObject({ httpOnly: true, secure: true });
        expect(mocks.write.mock.calls[0][0].where).toMatchObject({
            session_token_version: 7,
            password_hash: { not: null },
        });
    });

    it('refuses stale OAuth proof, an unverified email and a plain session', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const oauth = await signSession(account.id, 7, 'google');
        mocks.user.mockResolvedValueOnce({ ...account, email_verified: false });
        expect((await POST(req(oauth))).status).toBe(403);
        expect((await POST(req(await signSession(account.id, 7)))).status).toBe(403);
        vi.setSystemTime(Date.now() + 600000);
        expect((await POST(req(oauth))).status).toBe(403);
        expect(mocks.write).not.toHaveBeenCalled();
    });

    it('does not issue a cookie or invalidate links for a lost version race', async () => {
        mocks.write.mockResolvedValueOnce({ count: 0 });
        const res = await POST(req(await signSession(account.id, 7, 'google')));
        expect(res.status).toBe(409);
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(mocks.invalidate).not.toHaveBeenCalled();
    });

    it('rejects absent, invalidated, disabled and wrong-tenant sessions and a switched account', async () => {
        const session = await signSession(account.id, 7, 'google');
        expect((await POST(req(''))).status).toBe(401);
        expect((await POST(req(await signSession(account.id, 6)))).status).toBe(401);
        mocks.user.mockResolvedValueOnce({ ...account, status: 'banned' });
        expect((await POST(req(session))).status).toBe(401);
        mocks.tenant.mockResolvedValueOnce([{ id: 'another-tenant', status: 'active' }]);
        expect((await POST(req(session))).status).toBe(401);
        expect((await POST(req(session, { ...passwords, email: 'other@test.com' }))).status).toBe(409);
        expect(mocks.write).not.toHaveBeenCalled();
    });

    it('rejects cross-origin, non-JSON, too-short, truncated and mismatched password requests', async () => {
        const session = await signSession(account.id, 7, 'google');
        const invalidHeaders: Record<string, string>[] = [
            { origin: 'https://other.test' },
            { origin: '' },
            { 'sec-fetch-site': 'same-site' },
            { 'content-type': 'text/plain' },
        ];
        for (const headers of invalidHeaders) {
            expect((await POST(req(session, passwords, headers))).status).toBe(403);
        }
        for (const value of ['short', '密'.repeat(25), '😀'.repeat(4)]) {
            expect((await POST(req(session, { email, newPassword: value, confirmPassword: value }))).status).toBe(400);
        }
        expect((await POST(req(session, { ...passwords, confirmPassword: 'different' }))).status).toBe(400);
        expect(mocks.write).not.toHaveBeenCalled();
    });
});
