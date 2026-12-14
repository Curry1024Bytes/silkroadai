import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, type NextResponse } from 'next/server';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { recentOAuthProvider, signSession, verifySession } from '@/lib/auth/jwt';
import { readSignup } from '@/lib/auth/oauth/pending-signup';
import { GET as githubStart } from '../../github/start/route';
import { GET as googleStart } from '../../google/start/route';
import { GET as githubCallback } from '../../github/callback/route';
import { GET as googleCallback } from '../../google/callback/route';
import { GET as redeem } from '../route';

const db = vi.hoisted(() => ({
    tenant: { findMany: vi.fn(), findUnique: vi.fn() },
    oAuthHandoff: { create: vi.fn(), deleteMany: vi.fn() },
    user: { findUnique: vi.fn(), update: vi.fn() },
    oAuthAccount: { findUnique: vi.fn(), create: vi.fn() },
    $queryRaw: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ prisma: db }));
vi.mock('@/lib/auth/oauth/google', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/auth/oauth/google')>()),
    exchangeCodeForTokens: async () => ({ id_token: 'fixture' }),
    verifyGoogleIdToken: async () => ({ sub: '42', name: 'Test', email: 'me@example.org' }),
}));
vi.mock('@/lib/auth/oauth/github', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/auth/oauth/github')>()),
    exchangeCodeForToken: async () => ({ access_token: 'fixture' }),
    fetchGitHubUser: async () => ({ id: 42, login: 'Test' }),
    fetchGitHubVerifiedPrimaryEmail: async () => 'me@example.org',
}));

const hub = 'https://portal.test';
const partner = 'https://shop.test';
const user = { id: 'customer', tenant_id: 'a', status: 'active', session_token_version: 2, email_verified: true };
const tenant = {
    id: 'a',
    primary_domain: 'shop.test',
    domains: ['alias.test'],
    status: 'active',
    signup_enabled: true,
};
const providers = {
    google: { start: googleStart, callback: googleCallback },
    github: { start: githubStart, callback: githubCallback },
};
const session = '__Host-silkroad_session';
const registration = '__Host-oauth_pending_signup';

function request(url: string, cookie = '') {
    const u = new URL(url);
    return new NextRequest(`http://internal:3002${u.pathname}${u.search}`, {
        headers: { host: u.host, cookie, 'x-forwarded-proto': 'https', 'x-forwarded-host': 'ignored.test' },
    });
}
function cookies(res: NextResponse) {
    return res.cookies
        .getAll()
        .filter((c) => c.value)
        .map((c) => `${c.name}=${encodeURIComponent(c.value)}`)
        .join('; ');
}
function target(res: NextResponse) {
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    return res.headers.get('location')!;
}

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('APP_URL', hub);
    vi.stubEnv('PORTAL_HOST_ONLY_COOKIES', 'true');
    vi.stubEnv('BRAND_COOKIE_DOMAIN', '.portal.test');
    for (const provider of ['google', 'github']) {
        const prefix = `${provider.toUpperCase()}_OAUTH_`;
        vi.stubEnv(`${prefix}CLIENT_ID`, 'client');
        vi.stubEnv(`${prefix}CLIENT_SECRET`, 'fixture');
        vi.stubEnv(`${prefix}REDIRECT_URI`, `${hub}/api/auth/oauth/${provider}/callback`);
    }
    db.tenant.findMany.mockResolvedValue([tenant]);
    db.user.update.mockResolvedValue({});
    db.user.findUnique.mockResolvedValue(null);
    db.oAuthAccount.findUnique.mockResolvedValue(null);
    const rows = new Map<string, { proof: string; expires_at: Date }>();
    db.oAuthHandoff.create.mockImplementation(({ data }) => rows.set(data.digest, data));
    db.$queryRaw.mockImplementation((_sql, digest) => {
        const row = rows.get(digest);
        rows.delete(digest);
        return row && row.expires_at.getTime() > Date.now() ? [row] : [];
    });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
});

async function begin(provider: keyof typeof providers, reauthSession?: string) {
    const { start, callback } = providers[provider];
    const path = `/api/auth/oauth/${provider}`;
    const local = reauthSession ? `${session}=${reauthSession}` : '';
    const first = await start(request(`${partner}${path}/start${local ? '?reauth=1' : ''}`, local));
    const relay = target(first);
    expect(relay).toMatch(new RegExp(`^${hub}${path}/start\\?relay=`));
    expect(first.cookies.get(`__Host-oauth_${provider}_binding`)).toMatchObject({
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: '/',
    });
    const second = await start(request(relay));
    const authorize = new URL(target(second));
    expect(authorize.hostname).toBe(provider === 'google' ? 'accounts.google.com' : 'github.com');
    const callbackUrl = `${hub}${path}/callback`;
    expect(authorize.searchParams.get('redirect_uri')).toBe(callbackUrl);
    const state = authorize.searchParams.get('state')!;
    expect(state).toMatch(/^partner\.[a-f0-9]{64}$/);
    const returnToHub = (query = 'code=fixture', jar = cookies(second)) =>
        callback(request(`${callbackUrl}?state=${state}&${query}`, jar));
    return { returnToHub, binding: cookies(first), local, relay, hubCookies: cookies(second) };
}

async function handoff(provider: keyof typeof providers = 'google', reauthSession?: string) {
    const { returnToHub, binding, local } = await begin(provider, reauthSession);
    const response = await returnToHub();
    const url = target(response);
    expect(url).toMatch(/^https:\/\/shop\.test\/api\/auth\/oauth\/handoff\?/);
    expect(url).not.toContain('example.org');
    expect(cookies(response)).toBe('');
    expect(response.cookies.get(session)).toBeUndefined();
    expect(db.oAuthAccount.findUnique).not.toHaveBeenCalled();
    expect(db.user.findUnique).not.toHaveBeenCalled();
    const ticket = new URL(url).searchParams.get('ticket')!;
    const { data } = db.oAuthHandoff.create.mock.calls[0][0];
    expect(ticket).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(data)).not.toContain(ticket);
    expect(await readSignup(data.proof)).toBeNull();
    return { url, binding, finish: () => redeem(request(url, `${binding}; ${local}`)) };
}

describe('partner OAuth hub', () => {
    it.each(['google', 'github'] as const)('%s signup is deferred on the partner, not on the hub', async (provider) => {
        const { finish } = await handoff(provider);
        const res = await finish();
        expect(target(res)).toBe(`${partner}/portal/register/password`);
        expect(res.cookies.get(session)).toBeUndefined();
        expect(res.cookies.get(registration)?.domain).toBeUndefined();
        expect(await readSignup(res.cookies.get(registration)?.value)).toMatchObject({
            provider,
            tenantId: 'a',
            email: 'me@example.org',
        });
        expect(db.oAuthAccount.create).not.toHaveBeenCalled();
    });
    it('keeps pending signup local even with legacy platform cookie config', async () => {
        vi.stubEnv('PORTAL_HOST_ONLY_COOKIES', 'false');
        const res = await (await handoff()).finish();
        expect(res.cookies.get('oauth_pending_signup')?.domain).toBeUndefined();
        expect(await readSignup(res.cookies.get('oauth_pending_signup')?.value)).toMatchObject({ tenantId: 'a' });
    });
    it('issues one local session to the linked account even if signup closes', async () => {
        const { finish } = await handoff('github');
        db.tenant.findMany.mockResolvedValue([{ ...tenant, signup_enabled: false }]);
        db.oAuthAccount.findUnique.mockResolvedValue({ user });
        db.user.findUnique.mockResolvedValue(user);
        const results = await Promise.all([finish(), finish()]);
        expect(results.map(target).sort()).toEqual([
            `${partner}/dashboard`,
            `${partner}/login?oauth_error=state_mismatch`,
        ]);
        const issued = results.find((res) => res.cookies.get(session))!.cookies.get(session)!;
        expect(issued.domain).toBeUndefined();
        expect(await verifySession(issued.value)).toMatchObject({ userId: user.id });
        expect(await recentOAuthProvider(issued.value)).toBe('github');
        expect(db.user.update).toHaveBeenCalledTimes(1);
    });
    it('refuses new registrations if the partner closed signup during consent', async () => {
        const { finish } = await handoff();
        db.tenant.findMany.mockResolvedValue([{ ...tenant, signup_enabled: false }]);
        const res = await finish();
        expect(target(res)).toBe(`${partner}/login?oauth_error=signup_disabled`);
        expect(res.cookies.get(registration)).toBeUndefined();
    });
    it.each(['linked', 'verified', 'unverified'])(
        'refuses %s accounts from another site before writing anything',
        async (branch) => {
            const { finish } = await handoff();
            const other = {
                ...user,
                tenant_id: branch === 'linked' ? 'b' : PLATFORM_TENANT_ID,
                email_verified: branch === 'verified',
            };
            if (branch === 'linked') db.oAuthAccount.findUnique.mockResolvedValue({ user: other });
            else db.user.findUnique.mockResolvedValue(other);
            const res = await finish();
            expect(target(res)).toBe(`${partner}/login?oauth_error=wrong_site`);
            expect(res.cookies.get(session)).toBeUndefined();
            expect(db.oAuthAccount.create).not.toHaveBeenCalled();
            expect(db.user.update).not.toHaveBeenCalled();
        },
    );
    it('only links a verified same-site customer', async () => {
        const { finish } = await handoff();
        db.user.findUnique.mockResolvedValue(user);
        expect(target(await finish())).toBe(`${partner}/dashboard`);
        expect(db.oAuthAccount.create).toHaveBeenCalledWith({
            data: { provider: 'google', provider_account_id: '42', user_id: user.id },
        });
    });
    it('requires the original host, browser, provider and purpose, even for an alias of the same tenant', async () => {
        const { url, binding, finish } = await handoff();
        for (const [link, cookie] of [
            [url, ''],
            [url, binding + 'x'],
            [url.replace('shop.test', 'alias.test'), binding],
            [url.replace('google', 'github'), binding],
            [url + '&reauth=1', binding],
        ]) {
            expect(target(await redeem(request(link, cookie)))).toMatch(/state_mismatch|reauth=failed/);
        }
        expect(db.user.findUnique).not.toHaveBeenCalled();
        expect(target(await finish())).toBe(`${partner}/portal/register/password`);
    });
    it('rejects unbound, malformed, ambiguous, suspended and platform hosts as partner destinations', async () => {
        const url = `${partner}/api/auth/oauth/google/start`;
        db.tenant.findMany
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([tenant, tenant])
            .mockResolvedValueOnce([{ ...tenant, status: 'suspended' }]);
        for (let i = 0; i < 3; i++) expect((await googleStart(request(url))).status).toBe(403);
        expect((await googleStart(request(url.replace('shop.test', 'unknown.test')))).status).toBe(403);
        expect((await googleStart(new NextRequest(url, { headers: { host: 'shop.test,evil.test' } }))).status).toBe(
            403,
        );
        expect((await googleCallback(request(`${partner}/api/auth/oauth/google/callback`))).status).toBe(403);
    });
    it('rejects tampered relay, provider changes, missing hub context and stale state', async () => {
        const { relay, returnToHub, hubCookies } = await begin('google');
        expect((await googleStart(request(relay + 'x'))).status).toBe(403);
        expect((await githubStart(request(relay.replace('/google/', '/github/')))).status).toBe(403);
        const missing = hubCookies
            .split('; ')
            .filter((c) => !c.includes('_context'))
            .join('; ');
        expect(target(await returnToHub('code=fixture', missing))).toContain('state_mismatch');
        expect(target(await returnToHub('error=access_denied', ''))).toBe(`${hub}/?oauth_error=google_denied`);
        expect(db.oAuthHandoff.create).not.toHaveBeenCalled();
        expect(db.user.findUnique).not.toHaveBeenCalled();
    });
    it.each(['google', 'github'] as const)(
        '%s stale tabs do not clear a newer login on a different site',
        async (provider) => {
            const { start, callback } = providers[provider];
            const path = `/api/auth/oauth/${provider}`;
            const oldPartner = await begin(provider);
            const platform = await start(request(`${hub}${path}/start`, oldPartner.hubCookies));
            const state = new URL(target(platform)).searchParams.get('state')!;
            expect(state).toMatch(/^[a-f0-9]{64}$/);
            const platformCallback = (jar: string) =>
                callback(request(`${hub}${path}/callback?state=${state}&code=fixture`, jar));
            const stalePartner = await oldPartner.returnToHub('code=fixture', cookies(platform));
            expect(target(stalePartner)).toBe(`${hub}/?oauth_error=state_mismatch`);
            expect(stalePartner.headers.get('set-cookie')).toBeNull();
            expect(db.oAuthHandoff.create).not.toHaveBeenCalled();
            db.tenant.findMany.mockResolvedValueOnce([{ ...tenant, id: PLATFORM_TENANT_ID }]);
            const platformResult = await platformCallback(cookies(platform));
            expect(target(platformResult)).toBe(`${hub}/portal/register/password`);
            expect(await readSignup(platformResult.cookies.get(registration)?.value)).toMatchObject({
                tenantId: PLATFORM_TENANT_ID,
            });
            const latest = await begin(provider);
            const stalePlatform = await platformCallback(latest.hubCookies);
            expect(target(stalePlatform)).toBe(`${hub}/?oauth_error=state_mismatch`);
            expect(stalePlatform.headers.get('set-cookie')).toBeNull();
            expect(target(await latest.returnToHub())).toContain(`${partner}/api/auth/oauth/handoff?`);
            expect(db.oAuthHandoff.create).toHaveBeenCalledTimes(1);
        },
    );
    it.each(['google', 'github'] as const)('%s cancellation returns to the original login page', async (provider) => {
        const { returnToHub } = await begin(provider);
        expect(target(await returnToHub('error=access_denied'))).toBe(
            `${partner}/login?oauth_error=${provider}_denied`,
        );
        expect(db.oAuthHandoff.create).not.toHaveBeenCalled();
    });
    it('revalidates ownership before routing, then again at redemption', async () => {
        const { returnToHub } = await begin('google');
        db.tenant.findMany.mockResolvedValueOnce([{ ...tenant, id: 'b' }]);
        expect(target(await returnToHub())).toContain('state_mismatch');
        const { finish } = await handoff();
        db.tenant.findMany.mockResolvedValueOnce([{ ...tenant, status: 'suspended' }]);
        expect((await finish()).status).toBe(403);
        db.tenant.findMany.mockResolvedValueOnce([{ ...tenant, id: 'b' }]);
        expect(target(await finish())).toContain('state_mismatch');
        expect(db.user.findUnique).not.toHaveBeenCalled();
    });
    it('expires handoff and consent independently', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { finish } = await handoff();
        vi.setSystemTime(Date.now() + 61_000);
        expect(target(await finish())).toContain('state_mismatch');
        const { returnToHub, relay } = await begin('github');
        vi.setSystemTime(Date.now() + 601_000);
        expect((await githubStart(request(relay))).status).toBe(403);
        expect(target(await returnToHub())).toContain('state_mismatch');
        expect(db.user.findUnique).not.toHaveBeenCalled();
    });
    it.each([true, false])('reauth requires the same session and linked identity (match=%s)', async (matches) => {
        const { finish, url, binding } = await handoff('google', await signSession(user.id, 2));
        const other = `${binding}; ${session}=${await signSession(user.id, 2)}`;
        expect(target(await redeem(request(url, other)))).toBe(`${partner}/settings/security?reauth=failed`);
        db.user.findUnique.mockResolvedValue(user);
        db.oAuthAccount.findUnique.mockResolvedValue({ user_id: matches ? user.id : 'another' });
        const result = await finish();
        expect(target(result)).toBe(`${partner}/settings/security${matches ? '' : '?reauth=failed'}`);
        expect(await recentOAuthProvider(result.cookies.get(session)?.value)).toBe(matches ? 'google' : null);
        expect(db.oAuthAccount.create).not.toHaveBeenCalled();
        expect(db.user.update).not.toHaveBeenCalled();
    });
});
