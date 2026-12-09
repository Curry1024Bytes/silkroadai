import 'server-only';
import { createHash, timingSafeEqual } from 'node:crypto';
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
    accountTenants: ReadonlyMap<string, string>;
    gatewaySecret: string;
    selfService?: boolean;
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

    const selfService = process.env.TOONFLOW_SELF_SERVICE_ENABLED === 'true';
    if (selfService && (!sharedDomain || baseDomain !== 'studio.' + portal.hostname)) return null;
    const accountTenants = new Map<string, string>();
    const entries = (process.env.TOONFLOW_ACCOUNTS ?? '').split(',');
    for (const entry of entries) {
        if (selfService && !entry.trim()) continue;
        const parts = entry.trim().split(':');
        const [tenantId, userId] = parts.length === 1 ? [PLATFORM_TENANT_ID, parts[0]] : parts;
        if (parts.length > 2 || !UUID.test(tenantId) || !userId || !UUID.test(userId)) return null;
        if (accountTenants.has(userId) && accountTenants.get(userId) !== tenantId) return null;
        accountTenants.set(userId, tenantId);
    }
    return {
        portalOrigin,
        portalHost: portal.host,
        baseDomain,
        sameSiteWorkspace: sharedDomain,
        allowedAccounts: new Set(accountTenants.keys()),
        accountTenants,
        gatewaySecret,
        ...(selfService ? { selfService } : {}),
    };
}

export function getToonflowEntry(
    userId: string,
    tenantId = PLATFORM_TENANT_ID,
): { state: 'ready'; href: string } | { state: 'unavailable' } {
    const config = getToonflowConfig();
    return config?.selfService || config?.accountTenants.get(userId) === tenantId
        ? { state: 'ready', href: '/api/toonflow/launch' }
        : { state: 'unavailable' };
}

export interface StudioAccountIdentity {
    id: string;
    status: string;
    tenant_id: string | null;
    role: string;
    toonflow_disabled?: boolean;
}

export interface StudioTenant {
    id: string;
    status: string;
    brand_name: string;
    primary_domain: string | null;
    domains: string[];
    partner_owner_id: string | null;
    toonflow_enabled: boolean;
    toonflow_customer_enabled: boolean;
}

export function studioTenantId(user: { tenant_id: string | null }): string {
    return user.tenant_id ?? PLATFORM_TENANT_ID;
}

export function isStudioAccount(user: StudioAccountIdentity, tenant: StudioTenant): boolean {
    if (
        user.status !== 'active' ||
        user.toonflow_disabled ||
        tenant.status !== 'active' ||
        studioTenantId(user) !== tenant.id
    )
        return false;
    if (tenant.id === PLATFORM_TENANT_ID) return true;
    return (
        tenant.toonflow_enabled &&
        ((user.role === 'staff' && tenant.partner_owner_id === user.id) || tenant.toonflow_customer_enabled)
    );
}

/** White-label entry uses the verified, currently bound primary HTTPS domain. */
export function studioPortalOrigin(
    user: StudioAccountIdentity,
    tenant: StudioTenant,
    config: ToonflowConfig,
): string | undefined {
    if (!isStudioAccount(user, tenant)) return undefined;
    if (tenant.id === PLATFORM_TENANT_ID) return config.portalOrigin;
    const domain = tenant.primary_domain;
    if (!domain || !DNS_HOST.test(domain) || !tenant.domains.includes(domain)) return undefined;
    return 'https://' + domain;
}

export function workspaceHost(userId: string, config: ToonflowConfig): string {
    const tenantId = config.accountTenants.get(userId) ?? PLATFORM_TENANT_ID;
    const label =
        tenantId === PLATFORM_TENANT_ID
            ? 'u' + userId.replaceAll('-', '')
            : 't' +
              createHash('sha256')
                  .update(tenantId + ':' + userId)
                  .digest('hex')
                  .slice(0, 40);
    return config.sameSiteWorkspace
        ? 'studio-' + label + '.' + config.baseDomain.slice('studio.'.length)
        : label + '.' + config.baseDomain;
}

export function trustedGatewayHost(headers: Headers, config: ToonflowConfig): string | undefined {
    const secret = headers.get('x-toonflow-gateway-secret');
    if (!secret || !GATEWAY_SECRET.test(secret)) return undefined;
    if (!timingSafeEqual(Buffer.from(secret, 'hex'), Buffer.from(config.gatewaySecret, 'hex'))) return undefined;
    const host = headers.get('x-toonflow-host');
    if (!host || host !== headers.get('host') || headers.get('x-forwarded-proto') !== 'https') return undefined;
    return host;
}

export function identifyWorkspace(headers: Headers, config: ToonflowConfig): string | undefined {
    const host = trustedGatewayHost(headers, config);
    if (!host) return undefined;
    for (const userId of config.allowedAccounts) {
        if (host === workspaceHost(userId, config)) return userId;
    }
}
