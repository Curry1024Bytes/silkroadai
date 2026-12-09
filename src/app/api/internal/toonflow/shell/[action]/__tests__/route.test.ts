import { NextRequest } from 'next/server';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '../route';
import {
    authenticateShellSession,
    exchangeSelfServiceTicket,
    issueWorkspaceTicket,
    revokePriorShellSession,
    STUDIO_SHELL_COOKIE,
    STUDIO_SHELL_PENDING_COOKIE,
} from '@/lib/toonflow/grants';
import { ensureWorkspace, getWorkspace } from '@/lib/toonflow/workspace-scheduler';
import { getRoutableWorkspace } from '@/lib/toonflow/workspace-access';
vi.mock('@/lib/toonflow/grants', () => ({
    authenticateShellSession: vi.fn(),
    exchangeSelfServiceTicket: vi.fn(),
    issueWorkspaceTicket: vi.fn(),
    revokePriorShellSession: vi.fn(),
    STUDIO_SHELL_COOKIE: '__Host-llmroute_studio_shell',
    STUDIO_SHELL_PENDING_COOKIE: '__Host-llmroute_studio_shell_pending',
}));
vi.mock('@/lib/toonflow/workspace-scheduler', () => ({ ensureWorkspace: vi.fn(), getWorkspace: vi.fn() }));
vi.mock('@/lib/toonflow/workspace-access', () => ({ getRoutableWorkspace: vi.fn() }));
const shell = 'studio.portal.test';
const host = `studio-w${'a'.repeat(32)}.portal.test`;
const secret = 'a'.repeat(64);
const tenantId = 'tenant';
const userId = 'user';
const session = 'b'.repeat(43);
const prior = 'd'.repeat(43);
const ticket = 'c'.repeat(43);
const expiresAt = new Date(Date.now() + 10 * 60_000);
const shellAccount = {
    portalOrigin: 'https://partner.test',
    tenant: { id: tenantId },
    user: { id: userId },
    grant: { shell_expires_at: expiresAt },
} as unknown as NonNullable<Awaited<ReturnType<typeof authenticateShellSession>>>;
const workspace = { host, state: 'ready' } as unknown as Awaited<ReturnType<typeof ensureWorkspace>>;
function request(action: string, method = 'POST', overrides: Record<string, string> = {}, body?: string) {
    return new NextRequest(`https://${shell}/_llmroute/${action}`, {
        method,
        headers: {
            host: shell,
            'x-toonflow-host': shell,
            'x-forwarded-proto': 'https',
            'x-toonflow-gateway-secret': secret,
            origin: `https://${shell}`,
            'sec-fetch-site': 'same-origin',
            cookie: `${STUDIO_SHELL_COOKIE}=${session}`,
            ...overrides,
        },
        ...(body ? { body } : {}),
    });
}
function ctx(action: string) {
    return { params: Promise.resolve({ action }) };
}
beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('TOONFLOW_ENABLED', 'true');
    vi.stubEnv('TOONFLOW_PORTAL_ORIGIN', 'https://portal.test');
    vi.stubEnv('TOONFLOW_BASE_DOMAIN', shell);
    vi.stubEnv('PORTAL_HOST_ONLY_COOKIES', 'true');
    vi.stubEnv('BRAND_COOKIE_DOMAIN', '.portal.test');
    vi.stubEnv('TOONFLOW_SELF_SERVICE_ENABLED', 'true');
    vi.stubEnv('TOONFLOW_ACCOUNTS', '');
    vi.stubEnv('TOONFLOW_GATEWAY_SECRET', secret);
    vi.stubEnv('PORTAL_FLAVOR', '');
    vi.mocked(authenticateShellSession).mockResolvedValue(shellAccount);
    vi.mocked(getWorkspace).mockResolvedValue(workspace);
    vi.mocked(ensureWorkspace).mockResolvedValue(workspace);
    vi.mocked(getRoutableWorkspace).mockResolvedValue(
        workspace as unknown as NonNullable<Awaited<ReturnType<typeof getRoutableWorkspace>>>,
    );
    vi.mocked(exchangeSelfServiceTicket).mockResolvedValue({ session, expiresAt });
    vi.mocked(issueWorkspaceTicket).mockResolvedValue(ticket);
});
afterEach(() => vi.unstubAllEnvs());
describe('studio shell route', () => {
    it('sets a pending host-only session after a successful one-time bootstrap', async () => {
        const res = await POST(
            request(
                'bootstrap',
                'POST',
                { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://partner.test' },
                'ticket=' + ticket,
            ),
            ctx('bootstrap'),
        );
        expect(res.status).toBe(303);
        expect(res.headers.get('location')).toBe('/');
        expect(res.cookies.get(STUDIO_SHELL_PENDING_COOKIE)).toMatchObject({
            value: session,
            httpOnly: true,
            secure: true,
            sameSite: 'lax',
            path: '/',
        });
        expect(res.cookies.get(STUDIO_SHELL_COOKIE)).toBeUndefined();
        expect(exchangeSelfServiceTicket).toHaveBeenCalledWith('shell', ticket, 'https://partner.test');
    });
    it('promotes a pending session only after authentication and fences the old shell session', async () => {
        const res = await GET(
            request('page', 'GET', {
                cookie: `${STUDIO_SHELL_COOKIE}=${prior}; ${STUDIO_SHELL_PENDING_COOKIE}=${session}`,
            }),
            ctx('page'),
        );
        expect(res.status).toBe(200);
        expect(authenticateShellSession).toHaveBeenCalledWith(session);
        expect(revokePriorShellSession).toHaveBeenCalledWith(prior, session);
        expect(res.cookies.get(STUDIO_SHELL_COOKIE)?.value).toBe(session);
        expect(res.cookies.get(STUDIO_SHELL_PENDING_COOKIE)?.maxAge).toBe(0);
        expect(res.headers.get('content-security-policy')).toContain(`frame-src https://${host}`);
        expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
        expect(await res.text()).toContain(`${shellAccount.portalOrigin}/studio`);
    });
    it('rejects untrusted origins, malformed tickets and expired self-service grants', async () => {
        expect((await POST(request('status', 'POST', { origin: 'https://other.test' }), ctx('status'))).status).toBe(
            403,
        );
        expect((await POST(request('status', 'POST', { 'sec-fetch-site': 'cross-site' }), ctx('status'))).status).toBe(
            403,
        );
        expect(
            (
                await POST(
                    request('bootstrap', 'POST', { 'content-type': 'application/x-www-form-urlencoded' }, 'ticket=bad'),
                    ctx('bootstrap'),
                )
            ).status,
        ).toBe(400);
        vi.mocked(authenticateShellSession).mockResolvedValueOnce(null);
        expect((await POST(request('status'), ctx('status'))).status).toBe(401);
        expect(ensureWorkspace).not.toHaveBeenCalled();
    });
    it('returns waiting and offline states without creating a frame ticket', async () => {
        vi.mocked(ensureWorkspace).mockResolvedValueOnce({ ...workspace, state: 'waiting' });
        expect(
            await (await POST(request('status', 'POST', { 'x-toonflow-frame-needed': '1' }), ctx('status'))).json(),
        ).toEqual({ state: 'waiting', origin: 'https://' + host });
        vi.mocked(getRoutableWorkspace).mockResolvedValueOnce(null);
        expect(
            await (await POST(request('status', 'POST', { 'x-toonflow-frame-needed': '1' }), ctx('status'))).json(),
        ).toEqual({ state: 'offline', origin: 'https://' + host });
        expect(issueWorkspaceTicket).not.toHaveBeenCalled();
    });
    it('only issues ready frame tickets when the shell requests them', async () => {
        expect(
            await (await POST(request('status', 'POST', { 'x-toonflow-frame-needed': '0' }), ctx('status'))).json(),
        ).toEqual({ state: 'ready', origin: 'https://' + host });
        expect(issueWorkspaceTicket).not.toHaveBeenCalled();
        expect(getWorkspace).toHaveBeenCalledWith(tenantId, userId);
        expect(ensureWorkspace).not.toHaveBeenCalled();
        expect(
            await (await POST(request('status', 'POST', { 'x-toonflow-frame-needed': '1' }), ctx('status'))).json(),
        ).toEqual({ state: 'ready', origin: 'https://' + host, ticket });
        expect(ensureWorkspace).toHaveBeenCalledWith(tenantId, userId);
        expect(issueWorkspaceTicket).toHaveBeenCalledWith(session);
    });
    it('reports a stopped or not yet allocated workspace without waking it on passive polls', async () => {
        vi.mocked(getWorkspace)
            .mockResolvedValueOnce({ ...workspace, state: 'stopped' })
            .mockResolvedValueOnce(null);
        const passive = () => POST(request('status', 'POST', { 'x-toonflow-frame-needed': '0' }), ctx('status'));
        expect(await (await passive()).json()).toEqual({ state: 'stopped', origin: 'https://' + host });
        expect(await (await passive()).json()).toEqual({ state: 'stopped' });
        expect(ensureWorkspace).not.toHaveBeenCalled();
        expect(issueWorkspaceTicket).not.toHaveBeenCalled();
    });
    it('keeps a stopped browser tab passive until the user requests another frame', async () => {
        const page = await GET(request('page', 'GET'), ctx('page'));
        const script = (await page.text()).match(/<script nonce="[^"]+">([\s\S]+)<\/script>/)?.[1];
        expect(script).toBeTruthy();
        const element = () => ({ style: { display: '' }, hidden: false, textContent: '', append: vi.fn() });
        let retryClick = () => {};
        const elements = {
            waiting: element(),
            state: element(),
            retry: {
                ...element(),
                addEventListener: (_event: string, listener: () => void) => (retryClick = listener),
            },
            studio: element(),
        };
        const form = { submit: vi.fn(), append: vi.fn(), remove: vi.fn() };
        const replies = ['ready', 'stopping', 'stopped', 'stopped', 'ready'];
        const poll = vi.fn(async (url: string, options: { headers: Record<string, string> }) => {
            expect(url).toBe('/_llmroute/status');
            expect(['0', '1']).toContain(options.headers['X-Toonflow-Frame-Needed']);
            const state = replies.shift();
            return {
                ok: true,
                json: async () => ({ state, origin: 'https://' + host, ...(state === 'ready' ? { ticket } : {}) }),
            };
        });
        let refresh: () => Promise<void> = async () => {};
        runInNewContext(script!, {
            fetch: poll,
            document: {
                getElementById: (id: keyof typeof elements) => elements[id],
                createElement: (tag: string) => (tag === 'form' ? form : {}),
                body: { append: vi.fn() },
            },
            location: { reload: vi.fn() },
            setInterval: (callback: () => Promise<void>) => (refresh = callback),
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        await refresh();
        await refresh();
        await refresh();
        expect(elements.retry.textContent).toBe('重新打开');
        expect(elements.retry.hidden).toBe(false);
        expect(form.submit).toHaveBeenCalledTimes(1);
        retryClick();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(poll.mock.calls.map(([, options]) => options.headers['X-Toonflow-Frame-Needed'])).toEqual([
            '1',
            '0',
            '0',
            '0',
            '1',
        ]);
        expect(form.submit).toHaveBeenCalledTimes(2);
    });
    it('prepares and reopens a workspace without contacting any model or billing endpoint', async () => {
        const upstream = vi.fn(async () => {
            throw new Error('Workspace access must not make a model request');
        });
        vi.stubGlobal('fetch', upstream);
        try {
            vi.mocked(ensureWorkspace)
                .mockResolvedValueOnce({ ...workspace, state: 'starting' })
                .mockResolvedValueOnce(workspace)
                .mockResolvedValueOnce({ ...workspace, state: 'starting' })
                .mockResolvedValueOnce(workspace);
            for (const state of ['starting', 'ready', 'starting', 'ready']) {
                const response = await POST(
                    request('status', 'POST', { 'x-toonflow-frame-needed': '1' }),
                    ctx('status'),
                );
                expect(response.status).toBe(200);
                expect(await response.json()).toMatchObject({ state, origin: 'https://' + host });
            }
            expect(ensureWorkspace).toHaveBeenCalledTimes(4);
            expect(issueWorkspaceTicket).toHaveBeenCalledTimes(2);
            expect(upstream).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
