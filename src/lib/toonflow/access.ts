import 'server-only';
import { timingSafeEqual } from 'node:crypto';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { hostOnlyCookiesEnabled } from '@/lib/auth/cookie-policy';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DNS_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const GATEWAY_SECRET = /^[0-9a-f]{64}$/;
export const STUDIO_COOKIE = '__Host-llmroute_studio';

interface ToonflowConfig {
    portalOrigin: string;
    portalHost: string;
    baseDomain: string;
    sameSiteWorkspace: boolean;
    allowedAccounts: ReadonlySet<string>;
    gatewaySecret: string;
}

const sameDomain = (host: string, domain: string) => host === domain || host.endsWith('.' + domain);

export function getToonflowConfig(): ToonflowConfig | null {
    if (process.env.TOONFLOW_ENABLED !== 'true') return null;
    if (process.env.PORTAL_FLAVOR === 'seedance-enterprise') return null;

    const portalOrigin = process.env.TOONFLOW_PORTAL_ORIGIN?.trim();
    const baseDomain = process.env.TOONFLOW_BASE_DOMAIN?.trim().toLowerCase();
    const gatewaySecret = process.env.TOONFLOW_GATEWAY_SECRET?.trim();
    const brandDomain = process.env.BRAND_COOKIE_DOMAIN?.trim().toLowerCase().replace(/^[.]/, '');
    if (!portalOrigin || !baseDomain || !gatewaySecret || !DNS_HOST.test(baseDomain) || baseDomain.length > 219) {
        return null;
    }
    if (!GATEWAY_SECRET.test(gatewaySecret)) return null;
    const portal = URL.parse(portalOrigin);
    if (!portal || portal.protocol !== 'https:' || portal.origin !== portalOrigin || !DNS_HOST.test(portal.hostname)) {
        return null;
    }
    if (sameDomain(portal.hostname, baseDomain)) return null;
    const sharedDomain =
        sameDomain(baseDomain, portal.hostname) || Boolean(brandDomain && sameDomain(baseDomain, brandDomain));
    if (sharedDomain && (!hostOnlyCookiesEnabled() || baseDomain !== 'studio.' + portal.hostname)) return null;

    const accounts = (process.env.TOONFLOW_ACCOUNTS ?? '').split(',').map((value) => value.trim());
    if (accounts.some((id) => !UUID.test(id))) return null;
    return {
        portalOrigin,
        portalHost: portal.host,
        baseDomain,
        sameSiteWorkspace: sharedDomain,
        allowedAccounts: new Set(accounts),
        gatewaySecret,
    };
}

export function getToonflowEntry(userId: string): { state: 'ready'; href: string } | { state: 'unavailable' } {
    return getToonflowConfig()?.allowedAccounts.has(userId)
        ? { state: 'ready', href: '/api/toonflow/launch' }
        : { state: 'unavailable' };
}

export function isStudioAccount(user: { status: string; tenant_id: string | null }): boolean {
    return user.status === 'active' && (user.tenant_id === null || user.tenant_id === PLATFORM_TENANT_ID);
}

export function workspaceHost(userId: string, config: ToonflowConfig): string {
    const label = 'u' + userId.replaceAll('-', '');
    return config.sameSiteWorkspace
        ? 'studio-' + label + '.' + config.baseDomain.slice('studio.'.length)
        : label + '.' + config.baseDomain;
}

export function identifyWorkspace(headers: Headers, config: ToonflowConfig): string | undefined {
    const secret = headers.get('x-toonflow-gateway-secret');
    if (!secret || !GATEWAY_SECRET.test(secret)) return undefined;
    if (!timingSafeEqual(Buffer.from(secret, 'hex'), Buffer.from(config.gatewaySecret, 'hex'))) return undefined;
    const host = headers.get('x-toonflow-host');
    if (!host || host !== headers.get('host') || headers.get('x-forwarded-proto') !== 'https') return undefined;
    for (const userId of config.allowedAccounts) {
        if (host === workspaceHost(userId, config)) return userId;
    }
}
