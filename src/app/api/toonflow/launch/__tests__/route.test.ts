import { NextRequest } from 'next/server';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { issueShellTicket } from '@/lib/toonflow/grants';
import { POST } from '../route';

vi.mock('@/lib/auth/session', () => ({
    getSessionCookie: () => 'portal-session',
    getCurrentUser: async () => ({
        id: 'creator',
        tenant_id: 'partner',
        status: 'active',
        role: 'user',
        session_token_version: 3,
    }),
}));
vi.mock('@/lib/tenant/resolve', () => ({
    resolveTenantByHost: async () => ({
        id: 'partner',
        primary_domain: 'partner.test',
        domains: ['partner.test'],
        status: 'active',
        toonflow_enabled: true,
        toonflow_customer_enabled: true,
    }),
}));
vi.mock('@/lib/toonflow/grants', () => ({ issueShellTicket: vi.fn(), issueLaunchTicket: vi.fn() }));

afterEach(() => vi.unstubAllEnvs());

it('automatically posts a partner customer ticket to the clean studio origin without a second click', async () => {
    vi.stubEnv('PORTAL_FLAVOR', '');
    vi.stubEnv('PORTAL_HOST_ONLY_COOKIES', 'true');
    vi.stubEnv('TOONFLOW_ENABLED', 'true');
    vi.stubEnv('TOONFLOW_SELF_SERVICE_ENABLED', 'true');
    vi.stubEnv('TOONFLOW_ACCOUNTS', '');
    vi.stubEnv('TOONFLOW_PORTAL_ORIGIN', 'https://portal.test');
    vi.stubEnv('TOONFLOW_BASE_DOMAIN', 'studio.portal.test');
    vi.stubEnv('TOONFLOW_GATEWAY_SECRET', 'a'.repeat(64));
    const ticket = 'x'.repeat(43);
    vi.mocked(issueShellTicket).mockResolvedValue(ticket);
    const open = (origin: string) =>
        POST(
            new NextRequest('https://partner.test/api/toonflow/launch', {
                method: 'POST',
                headers: { host: 'partner.test', origin },
            }),
        );
    expect((await open('https://other.test')).status).toBe(403);
    expect(issueShellTicket).not.toHaveBeenCalled();
    const response = await open('https://partner.test');
    expect(response.status).toBe(200);
    expect(issueShellTicket).toHaveBeenCalledWith('creator', 3, 'portal-session', 'https://partner.test');
    const html = await response.text();
    expect(html).toContain('<form hidden method="post" action="https://studio.portal.test/_llmroute/bootstrap">');
    expect(html).toContain(`name="ticket" value="${ticket}"`);
    expect(html).not.toContain('<button');
    const script = html.match(/<script nonce="([^"]+)">([^<]+)<\/script>/)!;
    expect(response.headers.get('content-security-policy')).toContain(`script-src 'nonce-${script[1]}'`);
    const submit = vi.fn();
    runInNewContext(script[2], { document: { forms: [{ submit }] } });
    expect(submit).toHaveBeenCalledOnce();
});
