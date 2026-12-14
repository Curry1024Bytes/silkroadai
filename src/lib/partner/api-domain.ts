import 'server-only';
import type { PartnerApiDomain } from '@prisma/client';
import { CUSTOMER_API_BASE_URL } from '@/lib/public-config';
import { prisma } from '@/lib/db';
import { isPartnerTenant } from './group';

export const DAY = 86_400_000;
export const GRACE = 7 * DAY;
export const apiOrigin = (domain?: string | null) => (domain ? `https://${domain}` : CUSTOMER_API_BASE_URL);

export async function customerApiOrigin(tenantId?: string | null) {
    if (!isPartnerTenant(tenantId)) return CUSTOMER_API_BASE_URL;
    const active = await prisma.partnerApiDomain.findUnique({
        where: { tenant_id_state: { tenant_id: tenantId, state: 'active' } },
        select: { domain: true },
    });
    return apiOrigin(active?.domain);
}

export function activeOrRetiring(row: PartnerApiDomain, now: number) {
    return row.state === 'active' || (row.state === 'retiring' && !!row.valid_until && row.valid_until.getTime() > now);
}

const platform = new URL(CUSTOMER_API_BASE_URL).hostname;
const internal = new Set(['localhost', '127.0.0.1', '[::1]']);
export function isSharedApiHost(host: string) {
    return host === platform || host === 'ai.silkroadai.io' || internal.has(host);
}

/** Only the API vhost, never a tenant's website or a forwarded client header, determines the entry point. */
export function permitsApiHost(
    host: string,
    domains: PartnerApiDomain[],
    owner: boolean,
    system: boolean,
    now = Date.now(),
) {
    if (internal.has(host) && system) return true;
    if (isSharedApiHost(host)) {
        const active = domains.find((row) => row.state === 'active');
        return owner || !active || (!!active.valid_until && active.valid_until.getTime() > now);
    }
    return domains.some((row) => row.domain === host && activeOrRetiring(row, now));
}
