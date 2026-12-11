import 'server-only';

import { isIPv4 } from 'node:net';
import { getToonflowConfig } from './access';

const ZONE_ID = /^[a-f0-9]{32}$/i;
const RECORD_ID = /^[a-z0-9_-]{1,32}$/i;
const API_TIMEOUT_MS = 2_500;
const inFlight = new Map<string, Promise<void>>();

type CloudflareRecord = {
    id: string;
    type: string;
    name: string;
    content: string;
    proxied: boolean;
};

export class WorkspaceDnsError extends Error {
    constructor(
        public readonly code:
            | 'workspace_dns_unconfigured'
            | 'workspace_dns_legacy_host'
            | 'workspace_dns_conflict'
            | 'workspace_dns_unavailable',
    ) {
        super(code);
    }
}

function configuration(host: string) {
    const config = getToonflowConfig();
    const token = process.env.TOONFLOW_CLOUDFLARE_API_TOKEN?.trim();
    const zoneId = process.env.TOONFLOW_CLOUDFLARE_ZONE_ID?.trim();
    const ipv4 = process.env.TOONFLOW_WORKSPACE_DNS_IPV4?.trim();
    const previousIpv4 = process.env.TOONFLOW_WORKSPACE_DNS_PREVIOUS_IPV4?.trim();

    if (
        !config?.selfService ||
        !token ||
        !zoneId ||
        !ipv4 ||
        !ZONE_ID.test(zoneId) ||
        !isIPv4(ipv4) ||
        (previousIpv4 && !isIPv4(previousIpv4))
    ) {
        throw new WorkspaceDnsError('workspace_dns_unconfigured');
    }

    const suffix = config.baseDomain.slice('studio.'.length);
    const label = host.endsWith('.' + suffix) ? host.slice(0, -suffix.length - 1) : '';
    if (/^studio-u[0-9a-f]{32}$/.test(label)) throw new WorkspaceDnsError('workspace_dns_legacy_host');
    if (!/^studio-(?:w[0-9a-f]{32}|t[0-9a-f]{40})$/.test(label)) {
        throw new WorkspaceDnsError('workspace_dns_conflict');
    }

    return { token, zoneId, ipv4, previousIpv4 };
}

async function cloudflare(
    token: string,
    zoneId: string,
    pathname: string,
    signal: AbortSignal | undefined,
    init?: RequestInit,
): Promise<unknown> {
    try {
        signal?.throwIfAborted();
        const timeout = AbortSignal.timeout(API_TIMEOUT_MS);
        const response = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records${pathname}`, {
            ...init,
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                ...init?.headers,
            },
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            cache: 'no-store',
            redirect: 'error',
        });
        if (!response.ok || response.redirected) throw new Error('Cloudflare DNS request failed');
        const body = (await response.json()) as { success?: unknown; result?: unknown } | null;
        if (!body || body.success !== true || body.result === undefined)
            throw new Error('Cloudflare DNS request failed');
        return body.result;
    } catch {
        throw new WorkspaceDnsError('workspace_dns_unavailable');
    }
}

async function findRecord(token: string, zoneId: string, host: string, signal?: AbortSignal) {
    const query = new URLSearchParams({ name: host, per_page: '100' });
    const result = await cloudflare(token, zoneId, '?' + query.toString(), signal);
    if (!Array.isArray(result)) throw new WorkspaceDnsError('workspace_dns_unavailable');
    if (result.length > 1) throw new WorkspaceDnsError('workspace_dns_conflict');
    return result.length === 1 ? exactARecord(result[0], host) : null;
}

function exactARecord(value: unknown, host: string): CloudflareRecord {
    if (!value || typeof value !== 'object') throw new WorkspaceDnsError('workspace_dns_conflict');
    const { id, type, name, content, proxied } = value as Record<string, unknown>;
    if (
        typeof id !== 'string' ||
        !RECORD_ID.test(id) ||
        name !== host ||
        type !== 'A' ||
        typeof content !== 'string' ||
        !isIPv4(content) ||
        typeof proxied !== 'boolean'
    ) {
        throw new WorkspaceDnsError('workspace_dns_conflict');
    }
    return { id, type, name, content, proxied };
}

async function ensureWorkspaceDnsRecord(host: string, signal?: AbortSignal) {
    const { token, zoneId, ipv4, previousIpv4 } = configuration(host);
    const existing = await findRecord(token, zoneId, host, signal);

    if (!existing) {
        try {
            const result = await cloudflare(token, zoneId, '', signal, {
                method: 'POST',
                body: JSON.stringify({ type: 'A', name: host, content: ipv4, ttl: 1, proxied: true }),
            });
            const created = exactARecord(result, host);
            if (created.content !== ipv4 || !created.proxied) throw new WorkspaceDnsError('workspace_dns_conflict');
        } catch (error) {
            if (!(error instanceof WorkspaceDnsError) || error.code !== 'workspace_dns_unavailable') throw error;
            const raced = await findRecord(token, zoneId, host, signal);
            if (!raced) throw error;
            if (raced.content !== ipv4 || !raced.proxied) throw new WorkspaceDnsError('workspace_dns_conflict');
        }
        return;
    }

    if (existing.content === ipv4 && existing.proxied) return;
    // The caller has checked the authenticated workspace registration. Only
    // correct a record for a known gateway, including the approved migration origin.
    if (existing.content !== ipv4 && existing.content !== previousIpv4) {
        throw new WorkspaceDnsError('workspace_dns_conflict');
    }
    const result = await cloudflare(token, zoneId, '/' + existing.id, signal, {
        method: 'PATCH',
        body: JSON.stringify({ content: ipv4, proxied: true }),
    });
    const updated = exactARecord(result, host);
    if (updated.id !== existing.id || updated.content !== ipv4 || !updated.proxied) {
        throw new WorkspaceDnsError('workspace_dns_conflict');
    }
}

function waitForFlight(operation: Promise<void>, signal?: AbortSignal) {
    if (!signal) return operation;
    if (signal.aborted) return Promise.reject(new WorkspaceDnsError('workspace_dns_unavailable'));

    let abort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
        abort = () => reject(new WorkspaceDnsError('workspace_dns_unavailable'));
        signal.addEventListener('abort', abort, { once: true });
    });
    return Promise.race([operation, aborted]).finally(() => {
        if (abort) signal.removeEventListener('abort', abort);
    });
}

/** The authenticated caller must have verified the exact workspace in the persisted routing registry. */
export async function ensureWorkspaceDns(host: string, signal?: AbortSignal): Promise<void> {
    const pending = inFlight.get(host);
    if (pending) return waitForFlight(pending, signal);

    const operation = ensureWorkspaceDnsRecord(host, signal);
    inFlight.set(host, operation);
    try {
        await operation;
    } finally {
        if (inFlight.get(host) === operation) inFlight.delete(host);
    }
}
