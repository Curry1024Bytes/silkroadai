import 'server-only';

import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { isPartnerTenant } from '@/lib/partner/group';
import { loadPartnerModelQuotes } from '@/lib/partner/model-pricing';

export interface PartnerPriceDisplay {
    tenantId: string;
    openTiers: Set<string>;
    openGroups: Set<string>;
    models: Awaited<ReturnType<typeof loadPartnerModelQuotes>>;
}

export async function loadPartnerPriceDisplay(
    tenantId: string | null | undefined,
    options: { forOwner?: boolean } = {},
): Promise<PartnerPriceDisplay | null> {
    if (!isPartnerTenant(tenantId)) return null;
    const [tiers, models] = await Promise.all([
        prisma.channelGroup.findMany({
            where: { tenant_id: PLATFORM_TENANT_ID, enabled: true },
            select: { key: true, newapi_group: true },
        }),
        loadPartnerModelQuotes(tenantId, options),
    ]);
    const openGroups = new Set(tiers.filter((tier) => models.openTiers.has(tier.key)).map((tier) => tier.newapi_group));
    return { tenantId, openTiers: models.openTiers, openGroups, models };
}

export function partnerCanSellModel(display: PartnerPriceDisplay, model: string, tier: string): boolean {
    return display.models.prices.has(`${model}\u0000${tier}`);
}

/** 当前请求应使用哪个站点的价格口径：登录客户所属租户，否则按 Host 解析。 */
export async function resolveDisplayTenant(userTenantId: string | null, host: string | null): Promise<string> {
    if (userTenantId) return userTenantId;
    try {
        const { resolveTenantByHost } = await import('@/lib/tenant/resolve');
        return (await resolveTenantByHost(host)).id;
    } catch {
        return PLATFORM_TENANT_ID;
    }
}
