import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureWorkspaceDns, WorkspaceDnsError } from './workspace-dns';

const zoneId = 'a'.repeat(32);
const token = 'test-token';
const ipv4 = '103.214.172.38';
const host = 'studio-w' + 'b'.repeat(32) + '.llmroute.club';

function response(result: unknown, success = true, status = 200) {
    return new Response(JSON.stringify({ success, result }), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

function record(
    overrides: Partial<{ id: string; type: string; name: string; content: string; proxied: boolean }> = {},
) {
    return {
        id: 'record-id',
        type: 'A',
        name: host,
        content: ipv4,
        proxied: true,
        ...overrides,
    };
}

beforeEach(() => {
    vi.stubEnv('PORTAL_FLAVOR', '');
    vi.stubEnv('PORTAL_HOST_ONLY_COOKIES', 'true');
    vi.stubEnv('BRAND_COOKIE_DOMAIN', '.llmroute.club');
    vi.stubEnv('TOONFLOW_ENABLED', 'true');
    vi.stubEnv('TOONFLOW_PORTAL_ORIGIN', 'https://llmroute.club');
    vi.stubEnv('TOONFLOW_BASE_DOMAIN', 'studio.llmroute.club');
    vi.stubEnv('TOONFLOW_ACCOUNTS', '');
    vi.stubEnv('TOONFLOW_GATEWAY_SECRET', 'c'.repeat(64));
    vi.stubEnv('TOONFLOW_SELF_SERVICE_ENABLED', 'true');
    vi.stubEnv('TOONFLOW_CLOUDFLARE_API_TOKEN', token);
    vi.stubEnv('TOONFLOW_CLOUDFLARE_ZONE_ID', zoneId);
    vi.stubEnv('TOONFLOW_WORKSPACE_DNS_IPV4', ipv4);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe('workspace DNS provisioning', () => {
    it('creates an exact proxied A record for a new self-service host', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(response([])).mockResolvedValueOnce(response(record()));
        vi.stubGlobal('fetch', fetchMock);

        await ensureWorkspaceDns(host);

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[0][0]).toBe(
            `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records?name=${host}&per_page=100`,
        );
        expect(fetchMock.mock.calls[0][1]).toMatchObject({
            headers: { Authorization: `Bearer ${token}` },
            cache: 'no-store',
            redirect: 'error',
        });
        expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'POST' });
        expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
            type: 'A',
            name: host,
            content: ipv4,
            ttl: 1,
            proxied: true,
        });
    });

    it('leaves an already-correct record unchanged', async () => {
        const fetchMock = vi.fn().mockImplementation(() => response([record()]));
        vi.stubGlobal('fetch', fetchMock);

        await ensureWorkspaceDns(host);
        await ensureWorkspaceDns(host);

        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('refuses to alter an existing A record with the wrong target or proxy mode', async () => {
        const fetchMock = vi
            .fn()
            .mockImplementation(() => response([record({ content: '192.0.2.10', proxied: false })]));
        vi.stubGlobal('fetch', fetchMock);

        await expect(ensureWorkspaceDns(host)).rejects.toMatchObject({ code: 'workspace_dns_conflict' });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][1]?.method).toBeUndefined();
    });

    it('shares an in-flight create across concurrent launches', async () => {
        let listCount = 0;
        let createCount = 0;
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
            if (init?.method === 'POST') {
                createCount += 1;
                return response(record({ id: 'record-' + createCount }));
            }
            listCount += 1;
            return response(listCount === 1 ? [] : [record()]);
        });
        vi.stubGlobal('fetch', fetchMock);

        await Promise.all([ensureWorkspaceDns(host), ensureWorkspaceDns(host)]);
        await ensureWorkspaceDns(host);

        expect(createCount).toBe(1);
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('accepts only the exact record after a concurrent Cloudflare create conflict', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(response([]))
            .mockResolvedValueOnce(
                response({ errors: [{ code: 81057, message: 'record already exists' }] }, false, 409),
            )
            .mockResolvedValueOnce(response([record()]));
        vi.stubGlobal('fetch', fetchMock);

        await expect(ensureWorkspaceDns(host)).resolves.toBeUndefined();

        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'POST', redirect: 'error' });
        expect(fetchMock.mock.calls[2][0]).toBe(
            `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records?name=${host}&per_page=100`,
        );
    });

    it('fails closed for mismatched names, multiple A records, or incompatible record types', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        fetchMock.mockResolvedValueOnce(response([record({ name: 'studio-w' + 'c'.repeat(32) + '.llmroute.club' })]));
        await expect(ensureWorkspaceDns(host)).rejects.toMatchObject({ code: 'workspace_dns_conflict' });

        fetchMock.mockResolvedValueOnce(response([record(), record({ id: 'record-2' })]));
        await expect(ensureWorkspaceDns(host)).rejects.toMatchObject({ code: 'workspace_dns_conflict' });

        fetchMock.mockResolvedValueOnce(response([record({ type: 'AAAA', content: '2001:db8::1' })]));
        await expect(ensureWorkspaceDns(host)).rejects.toMatchObject({ code: 'workspace_dns_conflict' });

        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(fetchMock.mock.calls.every((call) => call[1]?.method !== 'POST')).toBe(true);
    });

    it('rejects an unexpected host in a successful create response', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(response([]))
            .mockResolvedValueOnce(response(record({ name: 'studio-w' + 'c'.repeat(32) + '.llmroute.club' })));
        vi.stubGlobal('fetch', fetchMock);

        await expect(ensureWorkspaceDns(host)).rejects.toMatchObject({ code: 'workspace_dns_conflict' });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('rejects API redirects without following them with the bearer token', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                new Response(null, { status: 302, headers: { Location: 'https://attacker.example/collect' } }),
            );
        vi.stubGlobal('fetch', fetchMock);

        await expect(ensureWorkspaceDns(host)).rejects.toMatchObject({ code: 'workspace_dns_unavailable' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][1]).toMatchObject({
            headers: { Authorization: `Bearer ${token}` },
            redirect: 'error',
        });
    });

    it('propagates a launch deadline to DNS API calls', async () => {
        const controller = new AbortController();
        let apiSignal: AbortSignal | undefined;
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
            apiSignal = init?.signal as AbortSignal;
            return new Promise<Response>((_, reject) => {
                apiSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            });
        });
        vi.stubGlobal('fetch', fetchMock);

        const pending = ensureWorkspaceDns(host, controller.signal);
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        controller.abort();

        await expect(pending).rejects.toMatchObject({ code: 'workspace_dns_unavailable' });
        expect(apiSignal?.aborted).toBe(true);
    });

    it('lets a shared-flight waiter abort without cancelling the original DNS request', async () => {
        let finishLookup!: (value: Response) => void;
        const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
            if (init?.method === 'POST') return Promise.resolve(response(record()));
            return new Promise<Response>((resolve) => {
                finishLookup = resolve;
            });
        });
        vi.stubGlobal('fetch', fetchMock);

        const original = ensureWorkspaceDns(host);
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        const waiterController = new AbortController();
        const waiter = ensureWorkspaceDns(host, waiterController.signal);
        waiterController.abort();

        await expect(waiter).rejects.toMatchObject({ code: 'workspace_dns_unavailable' });
        finishLookup(response([]));
        await expect(original).resolves.toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not recreate legacy pilot names or overwrite a CNAME', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        await expect(ensureWorkspaceDns('studio-u' + 'd'.repeat(32) + '.llmroute.club')).rejects.toMatchObject({
            code: 'workspace_dns_legacy_host',
        });
        expect(fetchMock).not.toHaveBeenCalled();

        fetchMock.mockResolvedValueOnce(
            response([{ id: 'record-id', type: 'CNAME', name: host, content: 'other.example', proxied: true }]),
        );
        await expect(ensureWorkspaceDns(host)).rejects.toMatchObject({ code: 'workspace_dns_conflict' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('fails closed when DNS configuration is missing or the provider is unavailable', async () => {
        vi.stubEnv('TOONFLOW_CLOUDFLARE_API_TOKEN', '');
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        await expect(ensureWorkspaceDns(host)).rejects.toBeInstanceOf(WorkspaceDnsError);
        expect(fetchMock).not.toHaveBeenCalled();

        vi.stubEnv('TOONFLOW_CLOUDFLARE_API_TOKEN', token);
        fetchMock.mockRejectedValueOnce(new Error('provider secret detail'));
        await expect(ensureWorkspaceDns(host)).rejects.toMatchObject({ code: 'workspace_dns_unavailable' });
    });
});
