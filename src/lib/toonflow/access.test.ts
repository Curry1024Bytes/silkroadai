import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getToonflowConfig, getToonflowEntry, identifyWorkspace, studioPortalOrigin, workspaceHost } from './access';

const userId = '0a8cc131-181e-43a0-835c-1f725a4f248a';
const otherId = '5cd7de91-85a5-4f18-a4cd-7ef85461316c';
const secret = 'a4'.repeat(32);

beforeEach(() => {
    vi.stubEnv('PORTAL_FLAVOR', '');
    vi.stubEnv('PORTAL_HOST_ONLY_COOKIES', 'false');
    vi.stubEnv('BRAND_COOKIE_DOMAIN', '.portal.test');
    vi.stubEnv('TOONFLOW_ENABLED', 'true');
    vi.stubEnv('TOONFLOW_PORTAL_ORIGIN', 'https://portal.test');
    vi.stubEnv('TOONFLOW_BASE_DOMAIN', 'studio.example.net');
    vi.stubEnv('TOONFLOW_ACCOUNTS', userId);
    vi.stubEnv('TOONFLOW_GATEWAY_SECRET', secret);
});

afterEach(() => vi.unstubAllEnvs());

describe('Toonflow pilot access', () => {
    it('only offers a launch to explicitly configured accounts', () => {
        expect(getToonflowEntry(userId)).toEqual({ state: 'ready', href: '/api/toonflow/launch' });
        expect(getToonflowEntry(otherId)).toEqual({ state: 'unavailable' });
        vi.stubEnv('TOONFLOW_ENABLED', 'false');
        expect(getToonflowEntry(userId)).toEqual({ state: 'unavailable' });
    });

    it.each([
        ['TOONFLOW_BASE_DOMAIN', 'studio.portal.test'],
        ['TOONFLOW_BASE_DOMAIN', 'studio.example.net/path'],
        ['TOONFLOW_PORTAL_ORIGIN', 'https://portal.test/studio'],
        ['TOONFLOW_PORTAL_ORIGIN', 'http://portal.test'],
        ['TOONFLOW_ACCOUNTS', userId + ',15'],
        ['TOONFLOW_GATEWAY_SECRET', 'short'],
        ['PORTAL_FLAVOR', 'seedance-enterprise'],
    ])('fails closed for %s=%s', (key, value) => {
        vi.stubEnv(key, value);
        expect(getToonflowConfig()).toBeNull();
    });

    it('requires a trusted gateway and consistent, mapped workspace host', () => {
        const config = getToonflowConfig()!;
        const host = workspaceHost(userId, config);
        expect(host).toBe('u0a8cc131181e43a0835c1f725a4f248a.studio.example.net');
        const headers = new Headers({ host, 'x-toonflow-host': host, 'x-forwarded-proto': 'https' });
        expect(identifyWorkspace(headers, config)).toBeUndefined();
        headers.set('x-toonflow-gateway-secret', secret);
        expect(identifyWorkspace(headers, config)).toBe(userId);
        headers.set('x-toonflow-host', workspaceHost(otherId, config));
        expect(identifyWorkspace(headers, config)).toBeUndefined();
        headers.set('host', workspaceHost(otherId, config));
        expect(identifyWorkspace(headers, config)).toBeUndefined();
    });

    it('requires the host-only cookie policy for the dedicated same-site Studio subdomain', () => {
        vi.stubEnv('TOONFLOW_BASE_DOMAIN', 'studio.portal.test');
        expect(getToonflowConfig()).toBeNull();
        vi.stubEnv('PORTAL_HOST_ONLY_COOKIES', 'true');
        const config = getToonflowConfig()!;
        const host = workspaceHost(userId, config);
        expect(host).toBe('studio-u0a8cc131181e43a0835c1f725a4f248a.portal.test');
        expect(workspaceHost(otherId, config)).toBe('studio-u5cd7de9185a54f18a4cd7ef85461316c.portal.test');
        const headers = new Headers({
            host,
            'x-toonflow-host': host,
            'x-forwarded-proto': 'https',
            'x-toonflow-gateway-secret': secret,
        });
        expect(identifyWorkspace(headers, config)).toBe(userId);
        headers.set('host', 'u0a8cc131181e43a0835c1f725a4f248a.studio.portal.test');
        headers.set('x-toonflow-host', 'u0a8cc131181e43a0835c1f725a4f248a.studio.portal.test');
        expect(identifyWorkspace(headers, config)).toBeUndefined();
        vi.stubEnv('TOONFLOW_BASE_DOMAIN', 'other.portal.test');
        expect(getToonflowConfig()).toBeNull();
    });

    it('binds a partner account to its provisioned tenant and independent workspace', () => {
        const tenantId = '5cd7de91-85a5-4f18-a4cd-7ef85461316c';
        const platformWorkspace = workspaceHost(userId, getToonflowConfig()!);
        vi.stubEnv('TOONFLOW_ACCOUNTS', tenantId + ':' + userId);
        const config = getToonflowConfig()!;
        const partnerWorkspace = workspaceHost(userId, config);
        expect(partnerWorkspace).not.toBe(platformWorkspace);
        expect(partnerWorkspace).toMatch(/^t[0-9a-f]{40}\.studio\.example\.net$/);
        expect(getToonflowEntry(userId).state).toBe('unavailable');
        expect(getToonflowEntry(userId, tenantId).state).toBe('ready');
        const headers = new Headers({
            host: partnerWorkspace,
            'x-toonflow-host': partnerWorkspace,
            'x-forwarded-proto': 'https',
            'x-toonflow-gateway-secret': secret,
        });
        expect(identifyWorkspace(headers, config)).toBe(userId);
        headers.set('host', platformWorkspace);
        headers.set('x-toonflow-host', platformWorkspace);
        expect(identifyWorkspace(headers, config)).toBeUndefined();
        vi.stubEnv('TOONFLOW_ACCOUNTS', userId + ',' + tenantId + ':' + userId);
        expect(getToonflowConfig()).toBeNull();
    });

    it('enforces platform entitlement, the owner switch and a currently bound primary domain', () => {
        const tenant = {
            id: otherId,
            status: 'active',
            brand_name: 'Partner',
            primary_domain: 'partner.example.org',
            domains: ['partner.example.org'],
            partner_owner_id: userId,
            toonflow_enabled: true,
            toonflow_customer_enabled: true,
        };
        const user = { id: userId, tenant_id: otherId, status: 'active', role: 'customer' };
        const config = getToonflowConfig()!;
        expect(studioPortalOrigin(user, tenant, config)).toBe('https://partner.example.org');
        expect(studioPortalOrigin(user, { ...tenant, domains: [] }, config)).toBeUndefined();
        expect(studioPortalOrigin(user, { ...tenant, toonflow_enabled: false }, config)).toBeUndefined();
        expect(studioPortalOrigin(user, { ...tenant, toonflow_customer_enabled: false }, config)).toBeUndefined();
        expect(
            studioPortalOrigin({ ...user, role: 'staff' }, { ...tenant, toonflow_customer_enabled: false }, config),
        ).toBe('https://partner.example.org');
        expect(studioPortalOrigin({ ...user, tenant_id: null }, tenant, config)).toBeUndefined();
    });
});
