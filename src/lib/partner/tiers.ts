import 'server-only';

import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { getDefaultChannelGroup, listEnabledChannelGroups } from '@/lib/channel-group';
import { prisma } from '@/lib/db';
import { isPartnerTenant } from '@/lib/partner/group';
import { loadPartnerModelQuotes } from '@/lib/partner/model-pricing';

export interface PartnerTierMultiplier {
    multiplier: number | null;
    model_specific: boolean;
    verified: boolean;
}

export function summarizePartnerTierMultipliers(quotes: Awaited<ReturnType<typeof loadPartnerModelQuotes>>) {
    const summaries: Record<string, PartnerTierMultiplier> = {};
    for (const tier of quotes.openTiers) {
        const suffix = `\u0000${tier}`;
        const modelKeys = [...quotes.prices.keys()].filter((key) => key.endsWith(suffix));
        const ratios = modelKeys.map((key) => quotes.ratios.get(key));
        const complete =
            ratios.length > 0 && ratios.every((ratio) => ratio != null && Number.isFinite(ratio) && ratio > 0);
        const normalized = complete ? [...new Set(ratios.map((ratio) => Number(ratio!.toFixed(8))))] : [];
        summaries[tier] =
            normalized.length === 1
                ? { multiplier: normalized[0], model_specific: false, verified: true }
                : { multiplier: null, model_specific: true, verified: true };
    }
    return summaries;
}

/** 复用平台拓扑，但客户只能选开放零售的档次，代理自用按批发价判断。 */
async function partnerGroups(tenantId: string, forOwner: boolean) {
    const [platform, quotes] = await Promise.all([
        listEnabledChannelGroups(PLATFORM_TENANT_ID),
        loadPartnerModelQuotes(tenantId, { forOwner }),
    ]);
    return {
        groups: platform.filter((group) => quotes.openTiers.has(group.key)),
        multipliers: summarizePartnerTierMultipliers(quotes),
    };
}

/** 同一次读取确定身份和默认档次。代理自用 Key 不继承客户的默认分组。 */
export async function loadCustomerTierOptions(tenantId: string | null, userId?: string) {
    if (!isPartnerTenant(tenantId)) {
        return {
            groups: await listEnabledChannelGroups(tenantId),
            configuredKey: null,
            forOwner: false,
            partnerTenant: false,
            partnerMultipliers: undefined,
        };
    }
    const tenant = await prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { partner_owner_id: true, partner_default_tier_key: true },
    });
    if (!tenant) throw new Error('Partner tenant unavailable');
    const forOwner = !!userId && tenant.partner_owner_id === userId;
    const partner = await partnerGroups(tenantId, forOwner);
    return {
        groups: partner.groups,
        configuredKey: forOwner ? null : tenant.partner_default_tier_key,
        forOwner,
        partnerTenant: true,
        partnerMultipliers: partner.multipliers,
    };
}

export async function listCustomerTierGroups(tenantId: string | null, userId?: string) {
    if (!userId && isPartnerTenant(tenantId)) return (await partnerGroups(tenantId, false)).groups;
    return (await loadCustomerTierOptions(tenantId, userId)).groups;
}

/** 仅未设置时沿用原来的自动选择。显式设置失效时不能静默切换价格档。 */
export function resolveCustomerDefaultTierGroup<T extends { key: string; is_default: boolean }>(
    groups: T[],
    configuredKey: string | null,
): T | undefined {
    if (configuredKey != null) return groups.find((group) => group.key === configuredKey);
    return groups.find((group) => group.is_default) ?? groups[0];
}

export async function getDefaultCustomerTierGroup(tenantId: string | null) {
    if (!isPartnerTenant(tenantId)) return getDefaultChannelGroup(tenantId);
    const { groups, configuredKey } = await loadCustomerTierOptions(tenantId);
    return resolveCustomerDefaultTierGroup(groups, configuredKey);
}
