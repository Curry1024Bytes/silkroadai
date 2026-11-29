import 'server-only';
import type { Tenant } from '@prisma/client';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { normalizeHost, resolveTenantByHost } from './resolve';

const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

export function getBoundPartnerOrigin(
    host: string | null | undefined,
    tenant: Pick<Tenant, 'id' | 'status' | 'primary_domain' | 'domains'>,
): string | undefined {
    if (tenant.id === PLATFORM_TENANT_ID || tenant.status !== 'active') return undefined;
    const domain = normalizeHost(host);
    if (!DOMAIN_RE.test(domain) || (tenant.primary_domain !== domain && !tenant.domains.includes(domain))) {
        return undefined;
    }
    return `https://${domain}`;
}

/** A payment return origin must belong to the order owner's currently bound tenant. */
export async function getPartnerCheckoutOrigin(
    host: string | null | undefined,
    tenantId: string | null | undefined,
): Promise<string | undefined> {
    if (!tenantId || tenantId === PLATFORM_TENANT_ID) return undefined;
    const domain = normalizeHost(host);
    if (!DOMAIN_RE.test(domain)) return undefined;
    const tenant = await resolveTenantByHost(domain);
    if (tenant.id !== tenantId) return undefined;
    return getBoundPartnerOrigin(domain, tenant);
}
