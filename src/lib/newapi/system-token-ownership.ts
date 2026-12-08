import 'server-only';

import { prisma } from '@/lib/db';
import { customerPricingKeyHash } from '@/lib/customer-pricing/identity';
import { isPartnerTenant } from '@/lib/partner/group';
import { listCustomerTierGroups } from '@/lib/partner/tiers';
import { getTokenForCustomer, getTokenKey } from './client';
import { systemTokenName } from './system-token-name';
import { nativeTokenBindingMatches, resolveCustomerTokenBindingForGroup } from '@/lib/customer-pricing/token-binding';

/** Group system tokens are hidden from the ordinary customer key table.
 * Revalidate an indexed credential before using it to authorize a local task
 * or look up private customer data. An old hash alone is insufficient.
 */
export async function resolveVerifiedSystemTokenOwner(raw: string) {
    if (!raw || /\s/.test(raw)) return null;
    const keyHash = customerPricingKeyHash(raw);
    const indexed = await prisma.customerPricingTokenIdentity.findUnique({
        where: { key_hash: keyHash },
        select: { token_id: true, user_id: true, tier_key: true },
    });
    if (!indexed) return null;
    const user = await prisma.user.findUnique({
        where: { id: indexed.user_id },
        select: {
            id: true,
            status: true,
            tenant_id: true,
            tenant: { select: { status: true } },
            newapi_user_id: true,
            newapi_access_token: true,
        },
    });
    if (
        !user ||
        user.status !== 'active' ||
        (isPartnerTenant(user.tenant_id) && user.tenant?.status !== 'active') ||
        !user.newapi_user_id ||
        !user.newapi_access_token
    ) {
        return null;
    }

    const tiers = await listCustomerTierGroups(user.tenant_id, user.id);
    const tier = tiers.find((group) => group.key === indexed.tier_key);
    if (!tier) return null;
    const group = tier.newapi_group;
    const binding = isPartnerTenant(user.tenant_id)
        ? { group, auto_groups: null, cross_group_retry: false }
        : await resolveCustomerTokenBindingForGroup(user.id, group);
    const auth = { userId: user.newapi_user_id, accessToken: user.newapi_access_token };
    const token = await getTokenForCustomer(auth, indexed.token_id);
    if (
        token.id !== indexed.token_id ||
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
    const live = await getTokenKey(auth, indexed.token_id);
    if (customerPricingKeyHash(live) !== keyHash) return null;
    return { id: user.id, tenant_id: user.tenant_id };
}
