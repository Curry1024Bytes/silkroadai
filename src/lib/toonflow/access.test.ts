import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getToonflowConfig, getToonflowEntry, identifyWorkspace, workspaceHost } from './access';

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
});
