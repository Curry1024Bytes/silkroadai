import 'server-only';

import { prisma } from '@/lib/db';
import { customerPricingKeyHash } from '@/lib/customer-pricing/identity';
import { isPartnerTenant } from '@/lib/partner/group';
import { listCustomerTierGroups } from '@/lib/partner/tiers';
import { getTokenForCustomer, getTokenKey } from './client';
import { systemTokenName } from './system-token-name';
import { nativeTokenBindingMatches, resolveCustomerTokenBindingForGroup } from '@/lib/customer-pricing/token-binding';

const userSelect = {
    id: true,
    status: true,
    tenant_id: true,
    tenant: { select: { status: true, partner_owner_id: true } },
    newapi_user_id: true,
    newapi_access_token: true,
    newapi_system_token_id: true,
} as const;

/** Group system tokens are hidden from the ordinary customer key table.
 * Revalidate an indexed credential before using it to authorize a local task
 * or look up private customer data. An old hash alone is insufficient.
 */
export async function resolveVerifiedSystemTokenOwner(raw: string, allowLegacyPrimary = false) {
    if (!raw || /\s/.test(raw)) return null;
    const keyHash = customerPricingKeyHash(raw);
    const indexed = await prisma.customerPricingTokenIdentity.findUnique({
        where: { key_hash: keyHash },
        select: { token_id: true, user_id: true, tier_key: true },
    });
    const user = indexed
        ? await prisma.user.findUnique({ where: { id: indexed.user_id }, select: userSelect })
        : allowLegacyPrimary
          ? await prisma.user.findFirst({ where: { newapi_system_token_value: raw }, select: userSelect })
          : null;
    if (
        !user ||
        user.status !== 'active' ||
        (isPartnerTenant(user.tenant_id) && user.tenant?.status !== 'active') ||
        !user.newapi_user_id ||
        !user.newapi_access_token
    ) {
        return null;
    }

    // Only the platform has a legacy primary token. Partner keys are
    // always tenant-scoped and indexed explicitly.
    if (!indexed && isPartnerTenant(user.tenant_id)) return null;
    const tokenId = indexed?.token_id ?? Number(user.newapi_system_token_id);
    if (!Number.isSafeInteger(tokenId) || tokenId <= 0) return null;
    const tiers = await listCustomerTierGroups(user.tenant_id, user.id);
    const matches = tiers.filter((group) =>
        indexed ? group.key === indexed.tier_key : group.newapi_group === 'default',
    );
    if (matches.length !== 1) return null;
    const tier = matches[0];
    const group = tier.newapi_group;
    const binding = isPartnerTenant(user.tenant_id)
        ? { group, auto_groups: null, cross_group_retry: false }
        : await resolveCustomerTokenBindingForGroup(user.id, group);
    const auth = { userId: user.newapi_user_id, accessToken: user.newapi_access_token };
    const token = await getTokenForCustomer(auth, tokenId);
    if (
        token.id !== tokenId ||
        token.user_id !== auth.userId ||
        token.name !== systemTokenName(group, user.tenant_id) ||
        token.status !== 1 ||
        token.expired_time !== -1 ||
        !token.unlimited_quota ||
        token.allow_ips?.trim() ||
        token.model_limits_enabled ||
        !nativeTokenBindingMatches(token, binding)
    ) {
        return null;
    }
    // Token IDs can remain unchanged across a key rotation. Check the current
    // raw value through the owner's native token API, comparing hashes only.
    const live = await getTokenKey(auth, tokenId);
    if (customerPricingKeyHash(live) !== keyHash) return null;
    return {
        id: user.id,
        tenant_id: user.tenant_id,
        tierKey: tier.key,
        publicGroup: group,
        nativeGroup: token.group,
        forOwner: isPartnerTenant(user.tenant_id) && user.tenant?.partner_owner_id === user.id,
    };
}
