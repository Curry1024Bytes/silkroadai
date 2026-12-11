import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRoutableWorkspace, resolveGatewayWorkspace } from './workspace-access';
import { GET as authorize } from '@/app/api/internal/toonflow/authorize/route';
import { authenticateStudioSession } from './grants';
import { touchWorkspace } from './workspace-scheduler';

const { workspaceFind, policyFind } = vi.hoisted(() => ({ workspaceFind: vi.fn(), policyFind: vi.fn() }));
vi.mock('@/lib/db', () => ({
    prisma: { toonflowWorkspace: { findUnique: workspaceFind }, toonflowResourcePolicy: { findUnique: policyFind } },
}));
vi.mock('./grants', () => ({ authenticateStudioSession: vi.fn() }));
vi.mock('./workspace-scheduler', () => ({ touchWorkspace: vi.fn() }));
const key = 'w' + 'c'.repeat(32);
const host = `studio-${key}.portal.test`;
const secret = 'a'.repeat(64);
const account = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const tenant = 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const origin = 'https://worker.private.test:8443';
function workspace() {
    return {
        host,
        instance_key: key,
        user_id: account,
        tenant_id: tenant,
        node_id: 'node-one',
        state: 'ready',
        node: { id: 'node-one', private_origin: origin, state: 'active', heartbeat_at: new Date() },
    };
}
function gatewayHeaders(overrides: Record<string, string> = {}) {
    return new Headers({
        host,
        'x-toonflow-host': host,
        'x-forwarded-proto': 'https',
        'x-toonflow-gateway-secret': secret,
        ...overrides,
    });
}
function authorizeRequest(cookie?: string) {
    const headers = gatewayHeaders(cookie ? { cookie: `__Host-llmroute_studio=${cookie}` } : {});
    return new NextRequest(`https://${host}/_llmroute/authorize`, { headers });
}
beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('PORTAL_FLAVOR', '');
    vi.stubEnv('PORTAL_HOST_ONLY_COOKIES', 'true');
    vi.stubEnv('BRAND_COOKIE_DOMAIN', '.portal.test');
    vi.stubEnv('TOONFLOW_ENABLED', 'true');
    vi.stubEnv('TOONFLOW_PORTAL_ORIGIN', 'https://portal.test');
    vi.stubEnv('TOONFLOW_BASE_DOMAIN', 'studio.portal.test');
    vi.stubEnv('TOONFLOW_ACCOUNTS', '');
    vi.stubEnv('TOONFLOW_GATEWAY_SECRET', secret);
    vi.stubEnv('TOONFLOW_SELF_SERVICE_ENABLED', 'true');
    vi.stubEnv('TOONFLOW_WORKER_DATA_ORIGINS', origin);
    workspaceFind.mockResolvedValue(workspace());
    policyFind.mockResolvedValue({ enabled: true, heartbeat_timeout_seconds: 30 });
});
afterEach(() => vi.unstubAllEnvs());

describe('dynamic studio gateway binding', () => {
    it('uses the registered workspace and node for the trusted host', async () => {
        const binding = await resolveGatewayWorkspace(gatewayHeaders());
        expect(binding).toMatchObject({
            userId: account,
            workspace: { host, tenant_id: tenant, instance_key: key, node: { id: 'node-one', private_origin: origin } },
        });
        expect(workspaceFind).toHaveBeenCalledWith({ where: { host }, include: { node: true } });
    });
    it('rejects unregistered and untrusted gateway requests', async () => {
        workspaceFind.mockResolvedValueOnce(null);
        expect(await resolveGatewayWorkspace(gatewayHeaders())).toBeNull();
        workspaceFind.mockClear();
        expect(
            await resolveGatewayWorkspace(gatewayHeaders({ 'x-toonflow-gateway-secret': 'b'.repeat(64) })),
        ).toBeNull();
        expect(
            await resolveGatewayWorkspace(
                gatewayHeaders({ 'x-toonflow-host': 'studio.portal.test', host: 'studio.portal.test' }),
            ),
        ).toBeNull();
        expect(await resolveGatewayWorkspace(gatewayHeaders({ 'x-forwarded-proto': 'http' }))).toBeNull();
        expect(workspaceFind).not.toHaveBeenCalled();
    });
    it('rejects a stale heartbeat, stopped workspace, and disabled node or policy', async () => {
        const row = workspace();
        workspaceFind.mockResolvedValueOnce({
            ...row,
            node: { ...row.node, heartbeat_at: new Date(Date.now() - 31_000) },
        });
        expect(await getRoutableWorkspace(host)).toBeNull();
        workspaceFind.mockResolvedValueOnce({ ...row, state: 'stopped' });
        expect(await getRoutableWorkspace(host)).toBeNull();
        workspaceFind.mockResolvedValueOnce({ ...row, node: { ...row.node, state: 'disabled' } });
        expect(await getRoutableWorkspace(host)).toBeNull();
        policyFind.mockResolvedValueOnce({ enabled: false, heartbeat_timeout_seconds: 30 });
        expect(await getRoutableWorkspace(host)).toBeNull();
    });
    it('requires exact configured data origins and instance host binding', async () => {
        const row = workspace();
        workspaceFind.mockResolvedValueOnce({
            ...row,
            node: { ...row.node, private_origin: 'https://other.private.test' },
        });
        expect(await getRoutableWorkspace(host)).toBeNull();
        workspaceFind.mockResolvedValueOnce({ ...row, host: 'studio-other.portal.test' });
        expect(await getRoutableWorkspace(host)).toBeNull();
        workspaceFind.mockResolvedValueOnce({ ...row, node: { ...row.node, private_origin: origin + '/path' } });
        expect(await getRoutableWorkspace(host)).toBeNull();
    });
    it('does not expose the retired pilot identity through the dynamic gateway', async () => {
        const pilotKey = 'u' + 'c'.repeat(32);
        const pilotHost = `studio-${pilotKey}.portal.test`;
        workspaceFind.mockResolvedValueOnce({ ...workspace(), host: pilotHost, instance_key: pilotKey });

        expect(await getRoutableWorkspace(pilotHost)).toBeNull();
    });
    it('forwards the trusted node identity headers only for the authenticated tenant', async () => {
        vi.mocked(authenticateStudioSession).mockResolvedValueOnce(null);
        expect((await authorize(authorizeRequest('session'))).status).toBe(401);
        const session = { tenant: { id: 'other-tenant' } } as NonNullable<
            Awaited<ReturnType<typeof authenticateStudioSession>>
        >;
        vi.mocked(authenticateStudioSession).mockResolvedValueOnce(session);
        expect((await authorize(authorizeRequest('session'))).status).toBe(403);
        expect(touchWorkspace).not.toHaveBeenCalled();
        vi.mocked(authenticateStudioSession).mockResolvedValueOnce({ tenant: { id: tenant } } as typeof session);
        const res = await authorize(authorizeRequest('session'));
        expect(res.status).toBe(204);
        expect(res.headers.get('X-Toonflow-Node-Origin')).toBe(origin);
        expect(res.headers.get('X-Toonflow-Node-Tls-Name')).toBe('worker.private.test');
        expect(res.headers.get('X-Toonflow-Workspace-Key')).toBe(key);
        expect(touchWorkspace).toHaveBeenCalledWith(tenant, account);
    });
});
