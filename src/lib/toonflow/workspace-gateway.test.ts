import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyWorkspaceGateway } from './workspace-gateway';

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
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

async function expectFailureAfterRetries(
    fetchMock: ReturnType<typeof vi.fn>,
    expectedCalls: number,
    expectedReason: string,
) {
    vi.useFakeTimers();
    const verification = verifyWorkspaceGateway(host);
    const assertion = expect(verification).rejects.toMatchObject({
        reason: expectedReason,
        message: 'workspace_gateway_unavailable',
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(expectedCalls);
}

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
        const fetchMock = vi.fn(() => Promise.resolve(dnsResponse(responseOverrides)));
        vi.stubGlobal('fetch', fetchMock);

        await expectFailureAfterRetries(fetchMock, 3, 'dns_mismatch');
    });

    it.each([403, 404, 500, 200, 302])('rejects an HTTPS gateway response of %s', async (status) => {
        const fetchMock = vi.fn((input: string | URL | Request) =>
            String(input).startsWith('https://cloudflare-dns.com/')
                ? Promise.resolve(dnsResponse())
                : Promise.resolve(new Response(null, { status })),
        );
        vi.stubGlobal('fetch', fetchMock);

        await expectFailureAfterRetries(fetchMock, 4, 'gateway_mismatch');
    });

    it('rejects a generic 401 response without the dynamic gateway marker', async () => {
        const fetchMock = vi.fn((input: string | URL | Request) =>
            String(input).startsWith('https://cloudflare-dns.com/')
                ? Promise.resolve(dnsResponse())
                : Promise.resolve(new Response(null, { status: 401 })),
        );
        vi.stubGlobal('fetch', fetchMock);

        await expectFailureAfterRetries(fetchMock, 4, 'gateway_mismatch');
    });

    it('fails closed when TLS or the public HTTPS request fails', async () => {
        const fetchMock = vi
            .fn()
            .mockImplementation((input: string | URL | Request) =>
                String(input).startsWith('https://cloudflare-dns.com/')
                    ? Promise.resolve(dnsResponse())
                    : Promise.reject(new TypeError('certificate verification failed')),
            );
        vi.stubGlobal('fetch', fetchMock);

        await expectFailureAfterRetries(fetchMock, 4, 'gateway_unavailable');
    });

    it('classifies DNS transport failures separately from DNS mismatches', async () => {
        const fetchMock = vi.fn().mockRejectedValue(new TypeError('DNS resolver unavailable'));
        vi.stubGlobal('fetch', fetchMock);

        await expectFailureAfterRetries(fetchMock, 3, 'dns_unavailable');
    });

    it('retries a transient DNS and gateway failure, then passes only after both checks succeed', async () => {
        vi.useFakeTimers();
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(dnsResponse({ Status: 3, Answer: [] }))
            .mockResolvedValueOnce(dnsResponse())
            .mockResolvedValueOnce(new Response(null, { status: 503 }))
            .mockResolvedValueOnce(new Response(null, { status: 403 }))
            .mockResolvedValueOnce(
                new Response(null, { status: 401, headers: { 'X-Llmroute-Workspace-Gateway': 'dynamic-v1' } }),
            );
        vi.stubGlobal('fetch', fetchMock);

        const verification = verifyWorkspaceGateway(host);
        await vi.advanceTimersByTimeAsync(2_000);
        await expect(verification).resolves.toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    it('does not send requests for the retired pilot or an unrelated host', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        await expect(verifyWorkspaceGateway('studio-u' + 'd'.repeat(32) + '.llmroute.club')).rejects.toMatchObject({
            reason: 'host_invalid',
        });
        await expect(verifyWorkspaceGateway('studio-w' + 'b'.repeat(32) + '.attacker.test')).rejects.toMatchObject({
            reason: 'host_invalid',
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reports a disabled gateway verifier as unavailable without sending probes', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        vi.stubEnv('TOONFLOW_SELF_SERVICE_ENABLED', 'false');

        await expect(verifyWorkspaceGateway(host)).rejects.toMatchObject({ reason: 'probe_unavailable' });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('classifies an aborted verification deadline without retrying', async () => {
        const fetchMock = vi.fn().mockRejectedValue(new TypeError('network unavailable'));
        vi.stubGlobal('fetch', fetchMock);
        const controller = new AbortController();
        const verification = verifyWorkspaceGateway(host, controller.signal);
        controller.abort();

        await expect(verification).rejects.toMatchObject({ reason: 'deadline_exceeded' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});
