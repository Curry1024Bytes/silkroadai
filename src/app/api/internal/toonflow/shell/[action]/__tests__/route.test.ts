import { NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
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
import {
    ensureWorkspace,
    getWorkspace,
    getLatestWorkspaceCheckpoint,
    getWorkspaceCheckpoint,
    requestWorkspaceCheckpoint,
} from '@/lib/toonflow/workspace-scheduler';
import { getRoutableWorkspace } from '@/lib/toonflow/workspace-access';
import { ensureWorkspaceDns, WorkspaceDnsError } from '@/lib/toonflow/workspace-dns';
import { verifyWorkspaceGateway, WorkspaceGatewayError } from '@/lib/toonflow/workspace-gateway';
vi.mock('@/lib/toonflow/grants', () => ({
    authenticateShellSession: vi.fn(),
    exchangeSelfServiceTicket: vi.fn(),
    issueWorkspaceTicket: vi.fn(),
    revokePriorShellSession: vi.fn(),
    STUDIO_SHELL_COOKIE: '__Host-llmroute_studio_shell',
    STUDIO_SHELL_PENDING_COOKIE: '__Host-llmroute_studio_shell_pending',
}));
vi.mock('@/lib/toonflow/workspace-scheduler', () => ({
    ensureWorkspace: vi.fn(),
    getWorkspace: vi.fn(),
    getLatestWorkspaceCheckpoint: vi.fn(),
    getWorkspaceCheckpoint: vi.fn(),
    requestWorkspaceCheckpoint: vi.fn(),
}));
vi.mock('@/lib/toonflow/workspace-access', () => ({ getRoutableWorkspace: vi.fn() }));
vi.mock('@/lib/toonflow/workspace-dns', async () => {
    const actual = await vi.importActual<typeof import('@/lib/toonflow/workspace-dns')>('@/lib/toonflow/workspace-dns');
    return { ...actual, ensureWorkspaceDns: vi.fn() };
});
vi.mock('@/lib/toonflow/workspace-gateway', async () => {
    const actual = await vi.importActual<typeof import('@/lib/toonflow/workspace-gateway')>(
        '@/lib/toonflow/workspace-gateway',
    );
    return { ...actual, verifyWorkspaceGateway: vi.fn() };
});
const shell = 'studio.portal.test';
const host = `studio-w${'a'.repeat(32)}.portal.test`;
const secret = 'a'.repeat(64);
const tenantId = 'tenant';
const userId = 'user';
const session = 'b'.repeat(43);
const prior = 'd'.repeat(43);
const ticket = 'c'.repeat(43);
const checkpointId = '1d4b96a5-2af2-43cd-9c42-720d2f9a9b4e';
const expiresAt = new Date(Date.now() + 10 * 60_000);
const shellAccount = {
    portalOrigin: 'https://partner.test',
    tenant: { id: tenantId, brand_name: '云端 & <影像>' },
    user: { id: userId },
    grant: { shell_expires_at: expiresAt },
} as unknown as NonNullable<Awaited<ReturnType<typeof authenticateShellSession>>>;
const workspace = { host, instance_key: 'w' + 'a'.repeat(32), state: 'ready' } as unknown as Awaited<
    ReturnType<typeof ensureWorkspace>
>;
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
type FrameMessage = {
    type: string;
    channel?: string;
    requestId?: string;
    dirty?: boolean;
    ok?: boolean;
    text?: string;
};
type BrowserEvent = { data?: FrameMessage; origin?: string; source?: object; preventDefault: () => void };
async function shellBrowser(replies: string[], checkpointReplies: Array<{ state: string; captured?: boolean }> = []) {
    const page = await GET(request('page', 'GET'), ctx('page'));
    const script = (await page.text()).match(/<script nonce="[^"]+">([\s\S]+)<\/script>/)?.[1];
    expect(script).toBeTruthy();
    const element = () => {
        const listeners = new Map<string, (event: BrowserEvent) => void>();
        return {
            style: { display: '' },
            hidden: false,
            disabled: false,
            inert: false,
            textContent: '',
            focus: vi.fn(),
            remove: vi.fn(),
            setAttribute: vi.fn(),
            removeAttribute: vi.fn(),
            addEventListener: (type: string, listener: (event: BrowserEvent) => void) => listeners.set(type, listener),
            dispatch: (type: string) => listeners.get(type)?.({ preventDefault: vi.fn() }),
        };
    };
    const origin = 'https://' + host;
    const frameWindow = { postMessage: vi.fn<(message: FrameMessage, targetOrigin: string) => void>() };
    const elements = {
        waiting: element(),
        state: element(),
        retry: element(),
        studio: { ...element(), contentWindow: frameWindow },
        save: element(),
        exit: { ...element(), href: shellAccount.portalOrigin + '/studio' },
        resume: element(),
        leave: element(),
        'operation-state': element(),
        'cloud-state': element(),
    };
    const form = { submit: vi.fn(), append: vi.fn(), remove: vi.fn() };
    const clipboardWriteText = vi.fn(async () => undefined);
    const poll = vi.fn(async (url: string, options: { headers: Record<string, string> }) => {
        expect(url).toBe('/_llmroute/status');
        if (options.headers['X-Toonflow-Checkpoint-Action']) {
            expect(options.headers['X-Toonflow-Checkpoint-Id']).toMatch(/^[a-f0-9-]{36}$/);
            const reply = checkpointReplies.shift();
            return { ok: Boolean(reply), json: async () => reply };
        }
        expect(['0', '1']).toContain(options.headers['X-Toonflow-Frame-Needed']);
        const state = replies.shift();
        return {
            ok: true,
            json: async () => ({
                state: state?.startsWith('ready:') ? 'ready' : state,
                origin,
                ...(state?.startsWith('ready:') ? { checkpoint: { state: state.split(':')[1] } } : {}),
                ...(state === 'ready' ? { ticket } : {}),
            }),
        };
    });
    const listeners = new Map<string, (event: BrowserEvent) => void>();
    const timeouts = new Map<number, { callback: () => void; delay: number }>();
    const location = { reload: vi.fn(), assign: vi.fn() };
    let refresh: () => Promise<void> = async () => {};
    let id = 0;
    runInNewContext(script!, {
        fetch: poll,
        document: {
            getElementById: (name: keyof typeof elements) => elements[name],
            createElement: (tag: string) =>
                tag === 'form'
                    ? form
                    : {
                          value: '',
                          style: {} as Record<string, string>,
                          setAttribute: vi.fn(),
                          select: vi.fn(),
                          setSelectionRange: vi.fn(),
                          remove: vi.fn(),
                      },
            body: { append: vi.fn(), appendChild: vi.fn() },
            execCommand: vi.fn(() => true),
        },
        navigator: { clipboard: { writeText: clipboardWriteText } },
        location,
        confirm: vi.fn(() => true),
        AbortSignal,
        crypto: { randomUUID: () => '1d4b96a5-2af2-43cd-9c42-' + String(++id).padStart(12, '0') },
        window: {
            addEventListener: (type: string, listener: (event: BrowserEvent) => void) => listeners.set(type, listener),
            removeEventListener: (type: string) => listeners.delete(type),
        },
        setTimeout: (callback: () => void, delay: number) => {
            timeouts.set(++id, { callback, delay });
            return id;
        },
        clearTimeout: (timer: number) => timeouts.delete(timer),
        setInterval: (callback: () => Promise<void>) => (refresh = callback),
    });
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
    await tick();
    return {
        elements,
        form,
        poll,
        refresh,
        tick,
        location,
        listeners,
        messages: frameWindow.postMessage,
        async message(data: FrameMessage, overrides: Partial<BrowserEvent> = {}) {
            await listeners.get('message')?.({
                data,
                origin,
                source: frameWindow,
                preventDefault: vi.fn(),
                ...overrides,
            });
        },
        clipboardWriteText,
        timeout(delay: number) {
            const entry = [...timeouts].find(([, timer]) => timer.delay === delay);
            expect(entry).toBeDefined();
            timeouts.delete(entry![0]);
            entry![1].callback();
        },
    };
}
beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('TOONFLOW_ENABLED', 'true');
    vi.stubEnv('TOONFLOW_PORTAL_ORIGIN', 'https://portal.test');
    vi.stubEnv('TOONFLOW_BASE_DOMAIN', shell);
    vi.stubEnv('PORTAL_HOST_ONLY_COOKIES', 'true');
    vi.stubEnv('BRAND_COOKIE_DOMAIN', '.portal.test');
    vi.stubEnv('TOONFLOW_SELF_SERVICE_ENABLED', 'true');
    vi.stubEnv('TOONFLOW_LIVE_CHECKPOINTS_ENABLED', 'false');
    vi.stubEnv('TOONFLOW_ACCOUNTS', '');
    vi.stubEnv('TOONFLOW_GATEWAY_SECRET', secret);
    vi.stubEnv('PORTAL_FLAVOR', '');
    vi.mocked(authenticateShellSession).mockResolvedValue(shellAccount);
    vi.mocked(getWorkspace).mockResolvedValue(workspace);
    vi.mocked(ensureWorkspace).mockResolvedValue(workspace);
    vi.mocked(ensureWorkspaceDns).mockResolvedValue(undefined);
    vi.mocked(verifyWorkspaceGateway).mockResolvedValue(undefined);
    vi.mocked(getRoutableWorkspace).mockResolvedValue(
        workspace as unknown as NonNullable<Awaited<ReturnType<typeof getRoutableWorkspace>>>,
    );
    vi.mocked(exchangeSelfServiceTicket).mockResolvedValue({ session, expiresAt });
    vi.mocked(issueWorkspaceTicket).mockResolvedValue(ticket);
    vi.mocked(getLatestWorkspaceCheckpoint).mockResolvedValue(null);
    vi.mocked(requestWorkspaceCheckpoint).mockResolvedValue({ state: 'pending' });
    vi.mocked(getWorkspaceCheckpoint).mockResolvedValue({ state: 'pending' });
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});
describe('studio shell route', () => {
    it('reuses shared gateway probes but checks routing and issues a fresh ticket on each open', async () => {
        vi.stubEnv('TOONFLOW_LIVE_CHECKPOINTS_ENABLED', 'true');
        vi.mocked(getWorkspace).mockResolvedValue({ ...workspace, shared_revision: 0 });
        const open = () => POST(request('status', 'POST', { 'x-toonflow-frame-needed': '1' }), ctx('status'));
        for (let i = 0; i < 2; i++)
            expect(await (await open()).json()).toMatchObject({ state: 'ready', shared: true, ticket });
        expect(ensureWorkspaceDns).toHaveBeenCalledTimes(1);
        expect(verifyWorkspaceGateway).toHaveBeenCalledTimes(1);
        expect(getLatestWorkspaceCheckpoint).not.toHaveBeenCalled();
        expect(ensureWorkspace).not.toHaveBeenCalled();
        expect(issueWorkspaceTicket).toHaveBeenCalledTimes(2);
        vi.mocked(getRoutableWorkspace).mockResolvedValueOnce(null);
        expect(await (await open()).json()).toMatchObject({ state: 'offline' });
        expect(issueWorkspaceTicket).toHaveBeenCalledTimes(2);
    });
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
        const html = await res.text();
        expect(html).toContain(`allow="fullscreen; clipboard-write https://${host}"`);
        expect(html).toContain(`${shellAccount.portalOrigin}/studio`);
        expect(html).toContain('<title>云端 &amp; &lt;影像&gt; · 创作台</title>');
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
        expect(ensureWorkspaceDns).toHaveBeenCalledWith(host, expect.any(AbortSignal));
        expect(verifyWorkspaceGateway).toHaveBeenCalledWith(host, expect.any(AbortSignal));
    });
    it('does not issue a frame ticket when exact workspace DNS provisioning fails', async () => {
        vi.mocked(ensureWorkspaceDns).mockRejectedValueOnce(new WorkspaceDnsError('workspace_dns_unavailable'));
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const response = await POST(request('status', 'POST', { 'x-toonflow-frame-needed': '1' }), ctx('status'));

        expect(await response.json()).toEqual({ state: 'dns_failed' });
        expect(issueWorkspaceTicket).not.toHaveBeenCalled();
        expect(verifyWorkspaceGateway).not.toHaveBeenCalled();
        const workspaceRef = createHash('sha256').update(host).digest('hex').slice(0, 16);
        expect(warning).toHaveBeenCalledWith('[toonflow/shell] workspace connectivity check failed', {
            reason: 'workspace_dns_unavailable',
            workspaceRef,
        });
    });
    it('does not issue a frame ticket until the public DNS and gateway probe passes', async () => {
        vi.mocked(verifyWorkspaceGateway).mockRejectedValueOnce(new WorkspaceGatewayError('dns_unavailable'));
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const response = await POST(request('status', 'POST', { 'x-toonflow-frame-needed': '1' }), ctx('status'));

        expect(await response.json()).toEqual({ state: 'gateway_failed' });
        expect(ensureWorkspaceDns).toHaveBeenCalledWith(host, expect.any(AbortSignal));
        expect(verifyWorkspaceGateway).toHaveBeenCalledWith(host, expect.any(AbortSignal));
        expect(issueWorkspaceTicket).not.toHaveBeenCalled();
        const workspaceRef = createHash('sha256').update(host).digest('hex').slice(0, 16);
        expect(warning).toHaveBeenCalledWith('[toonflow/shell] workspace connectivity check failed', {
            reason: 'dns_unavailable',
            workspaceRef,
        });
        const loggedFields = JSON.stringify(warning.mock.calls);
        for (const sensitiveValue of [host, tenantId, userId, secret]) {
            expect(loggedFields).not.toContain(sensitiveValue);
        }
        warning.mockRestore();
    });
    it('does not restart or republish a retired legacy pilot workspace', async () => {
        const pilotHost = 'studio-u' + 'd'.repeat(32) + '.llmroute.club';
        vi.mocked(getWorkspace).mockResolvedValueOnce({
            host: pilotHost,
            instance_key: 'u' + 'd'.repeat(32),
        } as unknown as Awaited<ReturnType<typeof getWorkspace>>);

        const response = await POST(request('status', 'POST', { 'x-toonflow-frame-needed': '1' }), ctx('status'));

        expect(await response.json()).toEqual({ state: 'migration_required' });
        expect(ensureWorkspace).not.toHaveBeenCalled();
        expect(ensureWorkspaceDns).not.toHaveBeenCalled();
        expect(issueWorkspaceTicket).not.toHaveBeenCalled();
    });
    it('reports a retired pilot on passive status polls without attempting to start it', async () => {
        const pilotHost = 'studio-u' + 'd'.repeat(32) + '.llmroute.club';
        vi.mocked(getWorkspace).mockResolvedValueOnce({
            host: pilotHost,
            instance_key: 'u' + 'd'.repeat(32),
        } as unknown as Awaited<ReturnType<typeof getWorkspace>>);

        const response = await POST(request('status'), ctx('status'));

        expect(await response.json()).toEqual({ state: 'migration_required' });
        expect(ensureWorkspace).not.toHaveBeenCalled();
        expect(ensureWorkspaceDns).not.toHaveBeenCalled();
        expect(issueWorkspaceTicket).not.toHaveBeenCalled();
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
        const browser = await shellBrowser(['ready', 'stopping', 'stopped', 'stopped', 'ready']);
        const { elements, form, poll } = browser;
        elements.studio.dispatch('load');
        const { channel } = browser.messages.mock.calls[0][0];
        browser.message({ type: 'llmroute:studio:ready', channel, dirty: false });
        await browser.refresh();
        await browser.refresh();
        await browser.refresh();
        expect(elements.retry.textContent).toBe('重新打开');
        expect(elements.retry.hidden).toBe(false);
        expect(form.submit).toHaveBeenCalledTimes(1);
        elements.retry.dispatch('click');
        await browser.tick();
        expect(poll.mock.calls.map(([, options]) => options.headers['X-Toonflow-Frame-Needed'])).toEqual([
            '1',
            '0',
            '0',
            '0',
            '1',
        ]);
        expect(form.submit).toHaveBeenCalledTimes(2);
    });
    it('retries iframe initialization and only applies dirty state from the active frame', async () => {
        const browser = await shellBrowser(['ready']);
        const { messages, listeners, elements } = browser;
        expect(listeners.has('beforeunload')).toBe(false);
        elements.studio.dispatch('load');
        const [init, origin] = messages.mock.calls[0];
        expect(init.type).toBe('llmroute:studio:init');
        expect(origin).toBe('https://' + host);
        browser.timeout(500);
        expect(messages).toHaveBeenLastCalledWith(init, origin);
        const ready = { type: 'llmroute:studio:ready', channel: init.channel, dirty: false };
        browser.message(ready, { origin: 'https://other.test' });
        browser.message(ready, { source: {} });
        browser.message({ ...ready, channel: 'prior-channel' });
        expect(listeners.has('beforeunload')).toBe(false);
        browser.message(ready);
        expect(listeners.has('beforeunload')).toBe(false);
        browser.message({ type: 'llmroute:studio:dirty', channel: init.channel, dirty: true });
        expect(listeners.has('beforeunload')).toBe(true);
    });
    it('shows the frame and save action only after its ready handshake', async () => {
        const browser = await shellBrowser(['ready']);
        const { elements } = browser;
        expect(elements.studio.style.display).toBe('none');
        expect(elements.waiting.style.display).toBe('grid');
        expect(elements.save.hidden).toBe(true);

        elements.studio.dispatch('load');
        const { channel } = browser.messages.mock.calls[0][0];
        browser.message({ type: 'llmroute:studio:ready', channel, dirty: false });
        expect(elements.studio.style.display).toBe('block');
        expect(elements.waiting.style.display).toBe('none');
        expect(elements.save.hidden).toBe(false);
    });

    it('reports a clipboard API rejection instead of treating the legacy copy command as success', async () => {
        const browser = await shellBrowser(['ready']);
        browser.elements.studio.dispatch('load');
        const { channel } = browser.messages.mock.calls[0][0];
        await browser.message({ type: 'llmroute:studio:ready', channel, dirty: false });
        browser.clipboardWriteText.mockRejectedValueOnce(new Error('Clipboard API denied'));

        const request = { type: 'llmroute:studio:clipboard-write-request', requestId: checkpointId, text: '消息内容' };
        await browser.message(request, { origin: 'https://attacker.test' });
        await browser.message(request, { source: {} });
        expect(browser.clipboardWriteText).not.toHaveBeenCalled();

        await browser.message(request);
        expect(browser.clipboardWriteText).toHaveBeenCalledWith('消息内容');
        expect(browser.messages).toHaveBeenLastCalledWith(
            { type: 'llmroute:studio:clipboard-write-result', requestId: checkpointId, ok: false },
            'https://' + host,
        );
    });

    it('confirms hosted iframe clipboard writes only after the browser API resolves', async () => {
        const browser = await shellBrowser(['ready']);
        browser.elements.studio.dispatch('load');
        const { channel } = browser.messages.mock.calls[0][0];
        await browser.message({ type: 'llmroute:studio:ready', channel, dirty: false });

        await browser.message({
            type: 'llmroute:studio:clipboard-write-request',
            requestId: checkpointId,
            text: '消息内容',
        });

        expect(browser.clipboardWriteText).toHaveBeenCalledWith('消息内容');
        expect(browser.messages).toHaveBeenLastCalledWith(
            { type: 'llmroute:studio:clipboard-write-result', requestId: checkpointId, ok: true },
            'https://' + host,
        );
    });

    it('offers a retry when the iframe does not send its ready handshake', async () => {
        const browser = await shellBrowser(['ready', 'ready']);
        const { elements } = browser;
        elements.studio.dispatch('load');

        browser.timeout(20000);
        expect(elements.studio.style.display).toBe('none');
        expect(elements.save.hidden).toBe(true);
        expect(elements.retry.hidden).toBe(false);
        expect(elements.state.textContent).toMatch(/没有响应/);
        elements.retry.dispatch('click');
        await browser.tick();
        expect(elements.save.hidden).toBe(true);
        expect(browser.form.submit).toHaveBeenCalledTimes(2);
    });
    it('shows an actionable DNS error and retries DNS before requesting a frame ticket', async () => {
        const browser = await shellBrowser(['dns_failed', 'ready']);
        const { elements, form, poll } = browser;
        expect(elements.studio.style.display).toBe('none');
        expect(elements.retry.hidden).toBe(false);
        expect(elements.state.textContent).toMatch(/域名暂不可用/);
        expect(form.submit).not.toHaveBeenCalled();

        elements.retry.dispatch('click');
        await browser.tick();
        expect(poll.mock.calls.map(([, options]) => options.headers['X-Toonflow-Frame-Needed'])).toEqual(['1', '1']);
        expect(form.submit).toHaveBeenCalledTimes(1);
        expect(elements.save.hidden).toBe(true);
    });
    it('shows a gateway verification error and retries before requesting a frame ticket', async () => {
        const browser = await shellBrowser(['gateway_failed', 'ready']);
        const { elements, form, poll } = browser;
        expect(elements.studio.style.display).toBe('none');
        expect(elements.retry.hidden).toBe(false);
        expect(elements.state.textContent).toMatch(/网关尚未通过连接检查/);
        expect(form.submit).not.toHaveBeenCalled();

        elements.retry.dispatch('click');
        await browser.tick();
        expect(poll.mock.calls.map(([, options]) => options.headers['X-Toonflow-Frame-Needed'])).toEqual(['1', '1']);
        expect(form.submit).toHaveBeenCalledTimes(1);
        expect(elements.save.hidden).toBe(true);
    });
    it('waits for the matching local save and exit replies before returning to the portal', async () => {
        const browser = await shellBrowser(['ready']);
        const { messages, elements, location } = browser;
        elements.studio.dispatch('load');
        const { channel } = messages.mock.calls[0][0];
        browser.message({ type: 'llmroute:studio:ready', channel, dirty: false });
        elements.save.dispatch('click');
        const save = messages.mock.lastCall![0];
        expect(save).toMatchObject({ type: 'llmroute:studio:save-request', channel });
        browser.message({ ...save, type: 'llmroute:studio:save-result', ok: true });
        expect(elements['operation-state'].textContent).toBe('已保存到工作台本地。');
        expect(location.assign).not.toHaveBeenCalled();

        elements.exit.dispatch('click');
        const exit = messages.mock.lastCall![0];
        expect(exit).toMatchObject({ type: 'llmroute:studio:exit-request', channel });
        expect(elements.studio.inert).toBe(true);
        const result = { ...exit, type: 'llmroute:studio:exit-result', ok: true };
        browser.message({ ...result, requestId: save.requestId });
        browser.message(result, { source: {} });
        expect(location.assign).not.toHaveBeenCalled();
        browser.message(result);
        expect(location.assign).toHaveBeenCalledWith(shellAccount.portalOrigin + '/studio');
        expect(browser.listeners.has('beforeunload')).toBe(false);
    });
    it('authenticates checkpoint requests and polls without allocating a new workspace', async () => {
        const checkpointHeaders = {
            'x-toonflow-checkpoint-action': 'request',
            'x-toonflow-checkpoint-id': checkpointId,
        };
        const submit = () => POST(request('status', 'POST', checkpointHeaders), ctx('status'));
        expect(await (await submit()).json()).toEqual({ state: 'pending' });
        expect(requestWorkspaceCheckpoint).toHaveBeenCalledWith(tenantId, userId, checkpointId);
        expect(
            await (
                await POST(
                    request('status', 'POST', {
                        ...checkpointHeaders,
                        'x-toonflow-checkpoint-action': 'status',
                    }),
                    ctx('status'),
                )
            ).json(),
        ).toEqual({ state: 'pending' });
        expect(getWorkspaceCheckpoint).toHaveBeenCalledWith(tenantId, userId, checkpointId);
        expect(
            (
                await POST(
                    request('status', 'POST', {
                        ...checkpointHeaders,
                        'x-toonflow-checkpoint-id': 'bad',
                    }),
                    ctx('status'),
                )
            ).status,
        ).toBe(400);
        expect(
            (
                await POST(
                    request('status', 'POST', {
                        ...checkpointHeaders,
                        origin: 'https://other.test',
                    }),
                    ctx('status'),
                )
            ).status,
        ).toBe(403);
        expect(ensureWorkspace).not.toHaveBeenCalled();
        expect(issueWorkspaceTicket).not.toHaveBeenCalled();
    });
    it('reports the latest checkpoint when reopening or passively polling', async () => {
        vi.stubEnv('TOONFLOW_LIVE_CHECKPOINTS_ENABLED', 'true');
        vi.mocked(getLatestWorkspaceCheckpoint).mockResolvedValue({ requestId: checkpointId, state: 'pending' });
        expect(await (await POST(request('status'), ctx('status'))).json()).toMatchObject({
            state: 'ready',
            checkpoint: { requestId: checkpointId, state: 'pending' },
        });
        expect(getLatestWorkspaceCheckpoint).toHaveBeenCalledWith(tenantId, userId);
        expect(ensureWorkspace).not.toHaveBeenCalled();
    });
    it('shows a pending cloud sync after local save and only confirms it after a completed checkpoint', async () => {
        vi.stubEnv('TOONFLOW_LIVE_CHECKPOINTS_ENABLED', 'true');
        const browser = await shellBrowser(
            ['ready', 'ready:succeeded'],
            [{ state: 'pending' }, { state: 'pending', captured: true }],
        );
        const { elements, messages, poll } = browser;
        elements.studio.dispatch('load');
        const { channel } = messages.mock.calls[0][0];
        browser.message({ type: 'llmroute:studio:ready', channel, dirty: false });
        elements.save.dispatch('click');
        const save = messages.mock.lastCall![0];
        browser.message({ ...save, type: 'llmroute:studio:save-result', ok: true });
        await browser.tick();
        expect(poll.mock.lastCall![1].headers).toMatchObject({
            'X-Toonflow-Checkpoint-Action': 'request',
            'X-Toonflow-Checkpoint-Id': save.requestId,
        });
        expect(elements['cloud-state'].textContent).toContain('准备云端副本');
        expect(elements.studio.inert).toBe(true);
        browser.timeout(1000);
        await browser.tick();
        expect(poll.mock.lastCall![1].headers).toMatchObject({
            'X-Toonflow-Checkpoint-Action': 'status',
            'X-Toonflow-Checkpoint-Id': save.requestId,
        });
        expect(elements['cloud-state'].textContent).toContain('正在同步');
        expect(elements.studio.inert).toBe(false);
        await browser.refresh();
        expect(elements['cloud-state'].textContent).toContain('已同步');
    });
    it('requires queue acknowledgement before exit and distinguishes a local save from failed cloud queueing', async () => {
        vi.stubEnv('TOONFLOW_LIVE_CHECKPOINTS_ENABLED', 'true');
        const browser = await shellBrowser(['ready'], [{ state: 'unavailable' }, { state: 'pending', captured: true }]);
        const { elements, messages, location } = browser;
        elements.studio.dispatch('load');
        const { channel } = messages.mock.calls[0][0];
        browser.message({ type: 'llmroute:studio:ready', channel, dirty: false });
        elements.exit.dispatch('click');
        browser.message({ ...messages.mock.lastCall![0], type: 'llmroute:studio:exit-result', ok: true });
        await browser.tick();
        expect(location.assign).not.toHaveBeenCalled();
        expect(elements['operation-state'].textContent).toContain('本地已保存');
        expect(elements.leave.hidden).toBe(false);
        elements.exit.dispatch('click');
        browser.message({ ...messages.mock.lastCall![0], type: 'llmroute:studio:exit-result', ok: true });
        await browser.tick();
        expect(location.assign).toHaveBeenCalledWith(shellAccount.portalOrigin + '/studio');
    });
    it('accepts a matching inner-project checkpoint request without leaving the studio', async () => {
        vi.stubEnv('TOONFLOW_LIVE_CHECKPOINTS_ENABLED', 'true');
        const browser = await shellBrowser(['ready'], [{ state: 'pending', captured: true }]);
        const { elements, messages, location } = browser;
        elements.studio.dispatch('load');
        const { channel } = messages.mock.calls[0][0];
        browser.message({ type: 'llmroute:studio:ready', channel, dirty: false });
        const checkpoint = { type: 'llmroute:studio:checkpoint-request', channel, requestId: checkpointId };
        browser.message(checkpoint, { source: {} });
        expect(messages.mock.calls).toHaveLength(1);
        browser.message(checkpoint);
        await browser.tick();
        expect(messages.mock.lastCall![0]).toMatchObject({
            type: 'llmroute:studio:checkpoint-result',
            channel,
            requestId: checkpointId,
            ok: true,
        });
        expect(location.assign).not.toHaveBeenCalled();
    });
    it('offers an explicit choice after failed or unavailable exit confirmation', async () => {
        const browser = await shellBrowser(['ready']);
        const { messages, elements, location } = browser;
        elements.studio.dispatch('load');
        const { channel } = messages.mock.calls[0][0];
        browser.message({ type: 'llmroute:studio:ready', channel, dirty: true });
        elements.exit.dispatch('click');
        const first = messages.mock.lastCall![0];
        browser.message({ ...first, type: 'llmroute:studio:exit-result', ok: false });
        expect(location.assign).not.toHaveBeenCalled();
        expect(elements.leave.hidden).toBe(false);
        expect(elements.resume.hidden).toBe(false);
        expect(elements.studio.inert).toBe(false);
        elements.resume.dispatch('click');
        expect(elements.leave.hidden).toBe(true);
        elements.exit.dispatch('click');
        expect(messages.mock.lastCall![0].requestId).not.toBe(first.requestId);
        browser.timeout(15000);
        expect(elements.leave.hidden).toBe(false);
        expect(location.assign).not.toHaveBeenCalled();
        elements.leave.dispatch('click');
        expect(location.assign).toHaveBeenCalledWith(shellAccount.portalOrigin + '/studio');
    });
    it('invalidates a pending exit if the active iframe loads another document', async () => {
        const browser = await shellBrowser(['ready']);
        const { messages, elements, location } = browser;
        elements.studio.dispatch('load');
        const { channel } = messages.mock.calls[0][0];
        browser.message({ type: 'llmroute:studio:ready', channel, dirty: true });
        elements.exit.dispatch('click');
        const oldRequest = messages.mock.lastCall![0];
        elements.studio.dispatch('load');
        expect(messages.mock.lastCall![0].channel).not.toBe(channel);
        browser.message({ ...oldRequest, type: 'llmroute:studio:exit-result', ok: true });
        expect(location.assign).not.toHaveBeenCalled();
        expect(elements.leave.hidden).toBe(false);
        expect(browser.listeners.has('beforeunload')).toBe(true);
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
