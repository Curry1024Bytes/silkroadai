import 'server-only';

import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { getDefaultChannelGroup, listEnabledChannelGroups } from '@/lib/channel-group';
import { prisma } from '@/lib/db';
import { isPartnerTenant } from '@/lib/partner/group';
import { loadPartnerModelQuotes } from '@/lib/partner/model-pricing';

/**
 * 代理复用平台的档次拓扑。可选档次分别由已发布的零售价和本人批发价决定。
 */
export async function listCustomerTierGroups(tenantId: string | null, userId?: string) {
    if (!isPartnerTenant(tenantId)) return listEnabledChannelGroups(tenantId);
    const tenant = userId
        ? await prisma.tenant.findUnique({ where: { id: tenantId }, select: { partner_owner_id: true } })
        : null;
    const [platform, quotes] = await Promise.all([
        listEnabledChannelGroups(PLATFORM_TENANT_ID),
        loadPartnerModelQuotes(tenantId, { forOwner: !!userId && tenant?.partner_owner_id === userId }),
    ]);
    return platform.filter((group) => quotes.openTiers.has(group.key));
}

export async function getDefaultCustomerTierGroup(tenantId: string | null) {
    if (!isPartnerTenant(tenantId)) return getDefaultChannelGroup(tenantId);
    const groups = await listCustomerTierGroups(tenantId);
    return groups.find((group) => group.is_default) ?? groups[0];
}
