import 'server-only';

import { isIPv4 } from 'node:net';
import { getToonflowConfig } from './access';

type DnsAnswer = { name?: unknown; type?: unknown; data?: unknown };
type DnsResponse = {
    Status?: unknown;
    Question?: Array<{ name?: unknown; type?: unknown }>;
    Answer?: DnsAnswer[];
};

export class WorkspaceGatewayError extends Error {
    constructor() {
        super('workspace_gateway_unavailable');
    }
}

function boundedSignal(signal: AbortSignal, timeoutMs: number) {
    return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

function normalizedDnsName(value: unknown) {
    return typeof value === 'string' ? value.replace(/\.$/, '').toLowerCase() : null;
}

function validateHost(host: string) {
    const config = getToonflowConfig();
    if (!config?.selfService) throw new WorkspaceGatewayError();

    const suffix = config.baseDomain.slice('studio.'.length);
    const label = host.endsWith('.' + suffix) ? host.slice(0, -suffix.length - 1) : '';
    if (!/^studio-(?:w[0-9a-f]{32}|t[0-9a-f]{40})$/.test(label)) throw new WorkspaceGatewayError();
}

async function verifyPublicDns(host: string, signal: AbortSignal) {
    const query = new URLSearchParams({ name: host, type: 'A' });
    const response = await fetch(`https://cloudflare-dns.com/dns-query?${query}`, {
        headers: {
            Accept: 'application/dns-json',
            'Cache-Control': 'no-cache, no-store',
            Pragma: 'no-cache',
        },
        redirect: 'error',
        cache: 'no-store',
        signal: boundedSignal(signal, 2_000),
    });
    if (!response.ok) throw new WorkspaceGatewayError();

    const value = (await response.json()) as DnsResponse;
    const questionMatches = value.Question?.some(
        (question) => normalizedDnsName(question.name) === host && question.type === 1,
    );
    const hostAnswers = value.Answer?.filter((answer) => normalizedDnsName(answer.name) === host) ?? [];
    const hasAliasAnswer = hostAnswers.some((answer) => answer.type === 5);
    const hasIPv4Answer = hostAnswers.some(
        (answer) => answer.type === 1 && typeof answer.data === 'string' && isIPv4(answer.data),
    );
    if (value.Status !== 0 || !questionMatches || hasAliasAnswer || !hasIPv4Answer) throw new WorkspaceGatewayError();
}

async function verifyPublicGateway(host: string, signal: AbortSignal) {
    const response = await fetch(`https://${host}/`, {
        method: 'GET',
        headers: {
            Accept: 'text/html',
            'Sec-Fetch-Site': 'none',
            'Sec-Fetch-Mode': 'navigate',
            'Sec-Fetch-Dest': 'document',
        },
        redirect: 'error',
        cache: 'no-store',
        signal: boundedSignal(signal, 2_500),
    });

    // The anonymous gateway must reach this workspace's Portal authorizer and
    // be denied for lack of a Studio cookie. Other responses indicate a bad
    // DNS target, TLS certificate, vhost, or Portal proxy path.
    if (response.status !== 401 || response.headers.get('X-Llmroute-Workspace-Gateway') !== 'dynamic-v1') {
        throw new WorkspaceGatewayError();
    }
}

/** Verify public DNS and the authenticated gateway path without using a ticket. */
export async function verifyWorkspaceGateway(host: string, signal = AbortSignal.timeout(6_000)) {
    try {
        validateHost(host);
        await verifyPublicDns(host, signal);
        await verifyPublicGateway(host, signal);
    } catch {
        throw new WorkspaceGatewayError();
    }
}
