import 'server-only';

import type { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth/session';
import { resolveTenantByHost } from '@/lib/tenant/resolve';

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

/** 白标域名决定站点报价，平台域名可按登录客户所属租户展示。 */
export async function resolveDisplayTenant(userTenantId: string | null, host: string | null): Promise<string> {
    const tenant = await resolveTenantByHost(host, true);
    return isPartnerTenant(tenant.id) ? tenant.id : (userTenantId ?? PLATFORM_TENANT_ID);
}

export async function getPricingViewer(request: NextRequest) {
    const user = await getCurrentUser(request);
    const tenantId = await resolveDisplayTenant(user?.tenant_id ?? null, request.headers.get('host'));
    return { user, tenantId };
}
