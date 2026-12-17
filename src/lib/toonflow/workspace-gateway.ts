import 'server-only';

import { isIPv4 } from 'node:net';
import { getToonflowConfig } from './access';

type DnsAnswer = { name?: unknown; type?: unknown; data?: unknown };
type DnsResponse = {
    Status?: unknown;
    Question?: Array<{ name?: unknown; type?: unknown }>;
    Answer?: DnsAnswer[];
};

const RETRY_DELAYS_MS = [250, 750] as const;

export type WorkspaceGatewayFailureReason =
    | 'host_invalid'
    | 'dns_unavailable'
    | 'dns_mismatch'
    | 'gateway_unavailable'
    | 'gateway_mismatch'
    | 'deadline_exceeded'
    | 'probe_unavailable';

export class WorkspaceGatewayError extends Error {
    constructor(readonly reason: WorkspaceGatewayFailureReason = 'probe_unavailable') {
        super('workspace_gateway_unavailable');
    }
}

function boundedSignal(signal: AbortSignal, timeoutMs: number) {
    return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

function waitBeforeRetry(signal: AbortSignal, delayMs: number) {
    return new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
            reject(new WorkspaceGatewayError('deadline_exceeded'));
            return;
        }

        const cleanup = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
        };
        const timer = setTimeout(() => {
            cleanup();
            resolve();
        }, delayMs);
        const onAbort = () => {
            cleanup();
            reject(new WorkspaceGatewayError('deadline_exceeded'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
    });
}

async function retryProbe(signal: AbortSignal, probe: () => Promise<void>) {
    for (let attempt = 0; ; attempt++) {
        try {
            await probe();
            return;
        } catch (error) {
            if (signal.aborted) throw new WorkspaceGatewayError('deadline_exceeded');
            if (attempt >= RETRY_DELAYS_MS.length) throw error;
            await waitBeforeRetry(signal, RETRY_DELAYS_MS[attempt]);
        }
    }
}

function normalizedDnsName(value: unknown) {
    return typeof value === 'string' ? value.replace(/\.$/, '').toLowerCase() : null;
}

function validateHost(host: string) {
    const config = getToonflowConfig();
    if (!config?.selfService) throw new WorkspaceGatewayError('probe_unavailable');

    const suffix = config.baseDomain.slice('studio.'.length);
    const label = host.endsWith('.' + suffix) ? host.slice(0, -suffix.length - 1) : '';
    if (!/^studio-(?:w[0-9a-f]{32}|t[0-9a-f]{40})$/.test(label)) {
        throw new WorkspaceGatewayError('host_invalid');
    }
}

async function verifyPublicDns(host: string, signal: AbortSignal) {
    const query = new URLSearchParams({ name: host, type: 'A' });
    let value: DnsResponse;
    try {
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
        if (!response.ok) throw new WorkspaceGatewayError('dns_unavailable');
        value = (await response.json()) as DnsResponse;
    } catch (error) {
        if (error instanceof WorkspaceGatewayError) throw error;
        throw new WorkspaceGatewayError('dns_unavailable');
    }

    const questionMatches = value.Question?.some(
        (question) => normalizedDnsName(question.name) === host && question.type === 1,
    );
    const hostAnswers = value.Answer?.filter((answer) => normalizedDnsName(answer.name) === host) ?? [];
    const hasAliasAnswer = hostAnswers.some((answer) => answer.type === 5);
    const hasIPv4Answer = hostAnswers.some(
        (answer) => answer.type === 1 && typeof answer.data === 'string' && isIPv4(answer.data),
    );
    if (value.Status !== 0 || !questionMatches || hasAliasAnswer || !hasIPv4Answer) {
        throw new WorkspaceGatewayError('dns_mismatch');
    }
}

async function verifyPublicGateway(host: string, signal: AbortSignal) {
    let response: Response;
    try {
        response = await fetch(`https://${host}/`, {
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
    } catch {
        throw new WorkspaceGatewayError('gateway_unavailable');
    }

    // The anonymous gateway must reach this workspace's Portal authorizer and
    // be denied for lack of a Studio cookie. Other responses indicate a bad
    // DNS target, TLS certificate, vhost, or Portal proxy path.
    if (response.status !== 401 || response.headers.get('X-Llmroute-Workspace-Gateway') !== 'dynamic-v1') {
        throw new WorkspaceGatewayError('gateway_mismatch');
    }
}

/** Verify public DNS and the authenticated gateway path without using a ticket. */
export async function verifyWorkspaceGateway(host: string, signal = AbortSignal.timeout(6_000)) {
    try {
        validateHost(host);
        await retryProbe(signal, () => verifyPublicDns(host, signal));
        await retryProbe(signal, () => verifyPublicGateway(host, signal));
    } catch (error) {
        if (error instanceof WorkspaceGatewayError) throw error;
        throw new WorkspaceGatewayError(signal.aborted ? 'deadline_exceeded' : 'probe_unavailable');
    }
}
