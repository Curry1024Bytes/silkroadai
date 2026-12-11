import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyWorkspaceGateway, WorkspaceGatewayError } from './workspace-gateway';

const host = 'studio-w' + 'b'.repeat(32) + '.llmroute.club';

function dnsResponse(overrides: Record<string, unknown> = {}) {
    return new Response(
        JSON.stringify({
            Status: 0,
            Question: [{ name: host + '.', type: 1 }],
            Answer: [{ name: host + '.', type: 1, TTL: 60, data: '104.16.1.1' }],
            ...overrides,
        }),
        { headers: { 'Content-Type': 'application/dns-json' } },
    );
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
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe('workspace public gateway verification', () => {
    it('checks public A resolution and a trusted HTTPS gateway response', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(dnsResponse())
            .mockResolvedValueOnce(
                new Response(null, { status: 401, headers: { 'X-Llmroute-Workspace-Gateway': 'dynamic-v1' } }),
            );
        vi.stubGlobal('fetch', fetchMock);

        await verifyWorkspaceGateway(host);

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[0][0]).toBe('https://cloudflare-dns.com/dns-query?name=' + host + '&type=A');
        expect(fetchMock.mock.calls[0][1]).toMatchObject({
            headers: { Accept: 'application/dns-json' },
            cache: 'no-store',
            redirect: 'error',
        });
        expect(fetchMock.mock.calls[1][0]).toBe('https://' + host + '/');
        expect(fetchMock.mock.calls[1][1]).toMatchObject({
            method: 'GET',
            headers: {
                'Sec-Fetch-Site': 'none',
                'Sec-Fetch-Mode': 'navigate',
                'Sec-Fetch-Dest': 'document',
            },
            cache: 'no-store',
            redirect: 'error',
        });
        expect(fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
        expect(fetchMock.mock.calls[1][1]?.signal).toBeInstanceOf(AbortSignal);
        expect((fetchMock.mock.calls[0][1]?.signal as AbortSignal).aborted).toBe(false);
        expect((fetchMock.mock.calls[1][1]?.signal as AbortSignal).aborted).toBe(false);
    });

    it.each([
        ['NXDOMAIN', { Status: 3, Answer: [] }],
        ['a mismatched question', { Question: [{ name: 'other.llmroute.club.', type: 1 }] }],
        ['no IPv4 answer', { Answer: [{ name: host + '.', type: 28, data: '2001:db8::1' }] }],
        [
            'an A record owned by another name',
            { Answer: [{ name: 'other.llmroute.club.', type: 1, data: '104.16.1.1' }] },
        ],
        [
            'a CNAME instead of an exact A record',
            {
                Answer: [
                    { name: host + '.', type: 5, data: 'alias.llmroute.club.' },
                    { name: 'alias.llmroute.club.', type: 1, data: '104.16.1.1' },
                ],
            },
        ],
    ])('rejects public DNS that has %s', async (_label, responseOverrides) => {
        const fetchMock = vi.fn().mockResolvedValueOnce(dnsResponse(responseOverrides));
        vi.stubGlobal('fetch', fetchMock);

        await expect(verifyWorkspaceGateway(host)).rejects.toBeInstanceOf(WorkspaceGatewayError);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each([403, 404, 500, 200, 302])('rejects an HTTPS gateway response of %s', async (status) => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(dnsResponse())
            .mockResolvedValueOnce(new Response(null, { status }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(verifyWorkspaceGateway(host)).rejects.toBeInstanceOf(WorkspaceGatewayError);
    });

    it('rejects a generic 401 response without the dynamic gateway marker', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(dnsResponse())
            .mockResolvedValueOnce(new Response(null, { status: 401 }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(verifyWorkspaceGateway(host)).rejects.toBeInstanceOf(WorkspaceGatewayError);
    });

    it('fails closed when TLS or the public HTTPS request fails', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(dnsResponse())
            .mockRejectedValueOnce(new TypeError('certificate verification failed'));
        vi.stubGlobal('fetch', fetchMock);

        await expect(verifyWorkspaceGateway(host)).rejects.toBeInstanceOf(WorkspaceGatewayError);
    });

    it('does not send requests for the retired pilot or an unrelated host', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        await expect(verifyWorkspaceGateway('studio-u' + 'd'.repeat(32) + '.llmroute.club')).rejects.toBeInstanceOf(
            WorkspaceGatewayError,
        );
        await expect(verifyWorkspaceGateway('studio-w' + 'b'.repeat(32) + '.attacker.test')).rejects.toBeInstanceOf(
            WorkspaceGatewayError,
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
