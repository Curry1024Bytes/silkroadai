import 'server-only';

import { createHash } from 'node:crypto';
import { isPartnerTenant } from '@/lib/partner/group';

export const PORTAL_INTERNAL_TOKEN_NAME = 'portal-internal';

export function systemTokenName(group: string, tenantId?: string | null) {
    if (isPartnerTenant(tenantId)) {
        const suffix = createHash('sha256')
            .update(JSON.stringify([tenantId, group]))
            .digest('hex')
            .slice(0, 24);
        return `${PORTAL_INTERNAL_TOKEN_NAME}-p-${suffix}`;
    }
    if (group === 'default') return PORTAL_INTERNAL_TOKEN_NAME;
    const name = `${PORTAL_INTERNAL_TOKEN_NAME}-${group}`;
    // new-api checks the UTF-8 byte length. A colon keeps shortened names
    // distinct from every literal group and partner name (both use '-').
    if (Buffer.byteLength(name, 'utf8') <= 50) return name;
    const digest = createHash('sha256').update(group).digest('hex').slice(0, 32);
    return `${PORTAL_INTERNAL_TOKEN_NAME}:${digest}`;
}
