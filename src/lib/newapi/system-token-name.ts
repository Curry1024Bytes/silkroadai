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
    return group === 'default' ? PORTAL_INTERNAL_TOKEN_NAME : `${PORTAL_INTERNAL_TOKEN_NAME}-${group}`;
}
