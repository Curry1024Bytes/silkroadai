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
    forOwner?: boolean;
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
    return { tenantId, forOwner: options.forOwner, openTiers: models.openTiers, openGroups, models };
}

export function partnerCanSellModel(display: PartnerPriceDisplay, model: string, tier: string): boolean {
    return display.models.prices.has(`${model}\u0000${tier}`);
}

/** 白标域名决定站点报价，平台域名可按登录客户所属租户展示。 */
function displayTenantId(userTenantId: string | null, hostTenantId: string): string {
    return isPartnerTenant(hostTenantId) ? hostTenantId : (userTenantId ?? PLATFORM_TENANT_ID);
}

export async function resolveDisplayTenant(userTenantId: string | null, host: string | null): Promise<string> {
    return displayTenantId(userTenantId, (await resolveTenantByHost(host, true)).id);
}

export async function getPricingViewer(request: NextRequest) {
    const user = await getCurrentUser(request);
    const site = await resolveTenantByHost(request.headers.get('host'), true);
    const tenantId = displayTenantId(user?.tenant_id ?? null, site.id);
    if (!isPartnerTenant(tenantId) || !user || user.tenant_id !== tenantId) return { user, tenantId, forOwner: false };

    // A staff role is not proof of ownership. On the platform host verify the user's own tenant.
    const tenant =
        site.id === tenantId
            ? site
            : await prisma.tenant.findUniqueOrThrow({
                  where: { id: tenantId },
                  select: { partner_owner_id: true, status: true },
              });
    return { user, tenantId, forOwner: tenant.status === 'active' && tenant.partner_owner_id === user.id };
}
