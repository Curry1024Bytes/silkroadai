/**
 * Portal-managed "system" token (PR-T1 Phase 0).
 *
 * Background — why a separate token, not the customer's:
 *   /v1/* model proxy on new-api accepts only `Bearer sk-…` from the
 *   customer's token table; the admin-token act-as pattern (gotcha #10)
 *   is for /api/* admin endpoints. Portal-managed services (image gen
 *   today; future chat UI / self-hosted models / image-to-image) need
 *   to call /v1/* on the customer's behalf. Re-using one of the
 *   customer's NewApiToken rows is fragile — they can revoke it.
 *
 * Solution: at first portal-managed service hit (or eagerly at register
 * / OAuth callback), provision an extra new-api token named
 * `portal-internal` and pin its sk- value to `User.newapi_system_token_value`.
 * Customer never sees it (the /keys page reads from the `NewApiToken`
 * Prisma table; the system token doesn't get a row there). Portal
 * forwards `Bearer sk-{value}` to /v1/* and quota deducts from the
 * customer's account just like a normal call.
 *
 * Lazy provision + race safety:
 *   - Read `User.newapi_system_token_value`. If non-null, return.
 *   - Otherwise create via the customer's existing access_token (3-step
 *     flow same as `provisionNewCustomer`: create → list → getKey).
 *   - Race-safe write-back via CAS: `updateMany WHERE token_value IS
 *     NULL`. Loser detects via `count === 0`, re-fetches winner's value,
 *     deletes its own orphan token in new-api.
 *
 * Server-only — no client bundle should reach for this. Adds the
 * standard `import 'server-only'` guard.
 */
import 'server-only';
import { prisma } from '@/lib/db';
import {
    createTokenForCustomer,
    deleteToken,
    getTokenForCustomer,
    getTokenKey,
    listTokensForCustomer,
    type NewApiToken,
} from './client';
import { formatTokenForDisplay } from './token-format';
import { nativeTokenBindingMatches, resolveCustomerTokenBindingForGroup } from '@/lib/customer-pricing/token-binding';
import type { NativeTokenBinding } from '@/lib/customer-pricing/types';
import { registerCustomerPricingSystemToken } from '@/lib/customer-pricing/identity';
import { isPartnerTenant } from '@/lib/partner/group';
import { PORTAL_INTERNAL_TOKEN_NAME, systemTokenName } from './system-token-name';
import { verifySystemKeyProof } from './system-token-verification';

/** Reserved token name on new-api side. Must match the filter applied
 *  in /api/portal/keys list/reveal/delete to avoid customer interaction
 *  with the system token. */
export { PORTAL_INTERNAL_TOKEN_NAME };

/** Error code surfaced when the user has no new-api linkage yet. The
 *  caller (e.g. POST /api/portal/image/generate) should map to a 4xx
 *  with a friendly message rather than 500. */
export class PortalSystemTokenError extends Error {
    constructor(
        message: string,
        public code:
            | 'user_not_found'
            | 'user_not_provisioned'
            | 'newapi_create_failed'
            | 'newapi_lookup_failed'
            | 'persistence_failed'
            | 'routing_group_required'
            | 'pricing_binding_mismatch',
    ) {
        super(message);
        this.name = 'PortalSystemTokenError';
    }
}

/**
 * Resolve a customer's portal system token in wire format (`sk-…`),
 * pinned to an explicit new-api routing **group**.
 *
 *   - missing / blank group → fail closed with `routing_group_required`.
 *   - literal 'default' → the primary token cached on the User row. Callers
 *     may only pass it after resolving that exact live group.
 *   - any other group (e.g. 'official') → a separate group-pinned token
 *     `portal-internal-{group}`, lazily find-or-created + process-cached.
 *     Lets the chat route premium / official-only models (group resolved
 *     server-side — see src/lib/chat/model-groups.ts) at the correct
 *     per-group price, with NO schema change.
 *
 * The token is never shown to the customer (the /keys page filters out every
 * `portal-internal*` name).
 */
export async function getOrCreateSystemToken(
    userId: string,
    group?: string,
    tenantId?: string | null,
    registerOwnership = false,
): Promise<string> {
    const g = (group ?? '').trim();
    if (!g) {
        throw new PortalSystemTokenError(
            `an explicit new-api routing group is required for user ${userId}`,
            'routing_group_required',
        );
    }
    if (isPartnerTenant(tenantId)) {
        return getGroupSystemToken(
            userId,
            g,
            { group: g, auto_groups: null, cross_group_retry: false },
            tenantId,
            registerOwnership,
        );
    }
    const binding = await resolveCustomerTokenBindingForGroup(userId, g);
    if (g === 'default') return getPrimarySystemToken(userId, binding, registerOwnership);
    return getGroupSystemToken(userId, g, binding, undefined, registerOwnership);
}

/** Process-local cache of group-pinned tokens: `${userId}:${group}` → wire
 *  sk-. Lost on restart (re-resolved via find-or-create) — fine for the
 *  low-traffic premium path; the primary token uses the durable User-row
 *  cache instead. */
const groupTokenCache = new Map<string, { tokenId: number; wire: string; indexedTenantId: string | null }>();

function verifySystemBinding(token: NewApiToken, binding: NativeTokenBinding, userId: number) {
    if (
        token.user_id !== userId ||
        token.status !== 1 ||
        !token.unlimited_quota ||
        token.expired_time !== -1 ||
        !nativeTokenBindingMatches(token, binding)
    )
        throw new PortalSystemTokenError(
            'System token pricing configuration is not verified',
            'pricing_binding_mismatch',
        );
}

async function getGroupSystemToken(
    userId: string,
    group: string,
    binding: NativeTokenBinding,
    partnerTenantId?: string,
    registerOwnership = false,
): Promise<string> {
    const cacheKey = `${userId}:${group}:${JSON.stringify(binding)}:${partnerTenantId ?? ''}`;
    const hit = groupTokenCache.get(cacheKey);
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, status: true, tenant_id: true, newapi_user_id: true, newapi_access_token: true },
    });
    if (!user) throw new PortalSystemTokenError(`user ${userId} not found`, 'user_not_found');
    if (
        registerOwnership &&
        (user.status !== 'active' || (partnerTenantId == null && isPartnerTenant(user.tenant_id)))
    ) {
        throw new PortalSystemTokenError('System token tenant or account changed', 'pricing_binding_mismatch');
    }
    if (partnerTenantId && user.tenant_id !== partnerTenantId) {
        throw new PortalSystemTokenError('System token tenant changed', 'pricing_binding_mismatch');
    }
    if (user.newapi_user_id == null || !user.newapi_access_token) {
        throw new PortalSystemTokenError(
            `user ${userId} has no new-api linkage; cannot provision ${group} system token`,
            'user_not_provisioned',
        );
    }
    const customerAuth = { accessToken: user.newapi_access_token, userId: user.newapi_user_id };
    if (hit) {
        if (registerOwnership) {
            const token = await getTokenForCustomer(customerAuth, hit.tokenId);
            verifySystemBinding(token, binding, user.newapi_user_id);
            if (token.id !== hit.tokenId || token.name !== systemTokenName(group, partnerTenantId)) {
                throw new PortalSystemTokenError('System token identity changed', 'pricing_binding_mismatch');
            }
            if (!(await verifySystemKeyProof(token, hit.wire)))
                throw new PortalSystemTokenError('System token credential changed', 'pricing_binding_mismatch');
            await registerCustomerPricingSystemToken({
                tokenId: hit.tokenId,
                tokenValue: hit.wire,
                userId,
                publicGroup: group,
                tenantId: user.tenant_id,
                includeOrdinary: true,
            });
            hit.indexedTenantId = user.tenant_id;
        } else if (isPartnerTenant(user.tenant_id) && hit.indexedTenantId !== user.tenant_id) {
            await registerCustomerPricingSystemToken({
                tokenId: hit.tokenId,
                tokenValue: hit.wire,
                userId,
                publicGroup: group,
                tenantId: user.tenant_id,
            });
            hit.indexedTenantId = user.tenant_id;
        }
        return hit.wire;
    }
    const tokenName = systemTokenName(group, partnerTenantId);

    let realKey: string;
    let tokenId: number;
    try {
        // find-or-create: list → match by name; create (group-pinned) if absent.
        const find = async (): Promise<NewApiToken | null> => {
            const { items } = await listTokensForCustomer(customerAuth, 1, 50);
            const m = items.filter((t) => t.name === tokenName).sort((a, b) => b.id - a.id)[0];
            return m ?? null;
        };
        let token = await find();
        if (token == null) {
            await createTokenForCustomer(customerAuth, {
                name: tokenName,
                ...binding,
                unlimited_quota: true, // gotcha #12 — budget gate is user.quota
                expired_time: -1,
            });
            token = await find();
            if (token == null) throw new Error(`token ${tokenName} not found after create`);
        }
        if (registerOwnership || binding.group === 'auto' || isPartnerTenant(user.tenant_id)) {
            verifySystemBinding(token, binding, user.newapi_user_id);
        }
        tokenId = token.id;
        realKey = await getTokenKey(customerAuth, token.id);
        if (registerOwnership || binding.group === 'auto' || isPartnerTenant(user.tenant_id))
            await registerCustomerPricingSystemToken({
                tokenId,
                tokenValue: realKey,
                userId,
                publicGroup: group,
                tenantId: user.tenant_id,
                ...(registerOwnership ? { includeOrdinary: true } : {}),
            });
    } catch (err) {
        throw new PortalSystemTokenError(
            `new-api ${group} token provision failed for user ${userId}: ${err instanceof Error ? err.message : String(err)}`,
            'newapi_create_failed',
        );
    }

    const wire = formatTokenForDisplay(realKey);
    groupTokenCache.set(cacheKey, { tokenId, wire, indexedTenantId: user.tenant_id ?? null });
    return wire;
}

/** Test seam: clear the process-local group-token cache between unit tests. */
export function _resetGroupTokenCacheForTest(): void {
    groupTokenCache.clear();
}

/** Called after a managed binding changes; keys themselves remain stable. */
export function invalidateSystemTokenCache(userId: string): void {
    for (const key of groupTokenCache.keys()) if (key.startsWith(`${userId}:`)) groupTokenCache.delete(key);
}

/**
 * Returns the user's primary (group=default) portal system token in **wire
 * format** (with `sk-` prefix), creating one on the first call.
 *
 * Idempotent + race-safe — concurrent callers may both create a new-api
 * token, but only one's value gets persisted; the loser cleans up its
 * orphan token. Steady-state cost is a single Prisma read per call
 * once provisioning is done.
 *
 * Throws `PortalSystemTokenError` for typed failure modes; un-typed
 * Errors bubble for unexpected upstream issues (caller should log +
 * 500). Call sites that can degrade gracefully (e.g. eager-provision at
 * register) should `.catch()` and fall back to lazy.
 */
async function getPrimarySystemToken(
    userId: string,
    binding: NativeTokenBinding,
    registerOwnership = false,
): Promise<string> {
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
            id: true,
            status: true,
            tenant_id: true,
            newapi_user_id: true,
            newapi_access_token: true,
            newapi_system_token_id: true,
            newapi_system_token_value: true,
        },
    });

    if (!user) {
        throw new PortalSystemTokenError(`user ${userId} not found`, 'user_not_found');
    }
    if (registerOwnership && (user.status !== 'active' || isPartnerTenant(user.tenant_id))) {
        throw new PortalSystemTokenError('System token tenant or account changed', 'pricing_binding_mismatch');
    }
    const indexToken = binding.group === 'auto' || isPartnerTenant(user.tenant_id);

    // Fast path: token already provisioned.
    if (user.newapi_system_token_value) {
        if (indexToken || registerOwnership) {
            if (!user.newapi_user_id || !user.newapi_access_token || !user.newapi_system_token_id)
                throw new PortalSystemTokenError(
                    'System token pricing identity is incomplete',
                    'pricing_binding_mismatch',
                );
            const token = await getTokenForCustomer(
                { accessToken: user.newapi_access_token, userId: user.newapi_user_id },
                Number(user.newapi_system_token_id),
            );
            verifySystemBinding(token, binding, user.newapi_user_id);
            if (
                registerOwnership &&
                (token.id !== Number(user.newapi_system_token_id) ||
                    token.name !== PORTAL_INTERNAL_TOKEN_NAME ||
                    !(await verifySystemKeyProof(token, user.newapi_system_token_value)))
            ) {
                throw new PortalSystemTokenError('System token credential changed', 'pricing_binding_mismatch');
            }
            if (indexToken)
                await registerCustomerPricingSystemToken({
                    tokenId: token.id,
                    tokenValue: user.newapi_system_token_value,
                    userId,
                    publicGroup: 'default',
                    tenantId: user.tenant_id,
                });
        }
        return formatTokenForDisplay(user.newapi_system_token_value);
    }

    if (user.newapi_user_id == null || !user.newapi_access_token) {
        throw new PortalSystemTokenError(
            `user ${userId} has no new-api linkage; cannot provision system token`,
            'user_not_provisioned',
        );
    }

    const customerAuth = {
        accessToken: user.newapi_access_token,
        userId: user.newapi_user_id,
    };

    // 3-step flow mirrors provisionNewCustomer / portal/keys POST:
    //   1. create (no return)
    //   2. list → find by name → get id
    //   3. getKey(id) → real sk-…
    let newapiTokenId: number;
    let realKey: string;

    try {
        await createTokenForCustomer(customerAuth, {
            name: PORTAL_INTERNAL_TOKEN_NAME,
            ...binding,
            unlimited_quota: true, // gotcha #12 — quota lives on user, not token
            expired_time: -1,
        });
    } catch (err) {
        throw new PortalSystemTokenError(
            `new-api createTokenForCustomer failed for user ${userId}: ${err instanceof Error ? err.message : String(err)}`,
            'newapi_create_failed',
        );
    }

    try {
        // pageSize 50 covers customer's max 10 manual keys + the new
        // portal-internal token; if a customer ever crosses 50 we'd need
        // pagination, but max-tokens-per-user is 10 (W6 D4) so 50 is safe.
        const list = await listTokensForCustomer(customerAuth, 1, 50);
        const matches = list.items.filter((t) => t.name === PORTAL_INTERNAL_TOKEN_NAME).sort((a, b) => b.id - a.id);
        if (matches.length === 0) {
            throw new Error(`created token name=${PORTAL_INTERNAL_TOKEN_NAME} not found in subsequent list`);
        }
        // If a previous half-failed attempt left an extra portal-internal
        // token, we picked the most-recent (id desc). Older orphan rows
        // remain on new-api side; not worth a cleanup here (rare; would
        // need extra delete calls + risk timeouts).
        newapiTokenId = matches[0].id;
        if (indexToken) verifySystemBinding(matches[0], binding, user.newapi_user_id);
        realKey = await getTokenKey(customerAuth, newapiTokenId);
    } catch (err) {
        throw new PortalSystemTokenError(
            `new-api list/getKey failed for user ${userId}: ${err instanceof Error ? err.message : String(err)}`,
            'newapi_lookup_failed',
        );
    }

    // Race-safe persist: only the first concurrent caller wins; losers
    // re-fetch and clean their orphan token.
    const claim = await prisma.user.updateMany({
        where: {
            id: userId,
            newapi_system_token_value: null,
        },
        data: {
            newapi_system_token_id: String(newapiTokenId),
            newapi_system_token_value: realKey,
        },
    });

    if (claim.count === 0) {
        const winner = await prisma.user.findUnique({
            where: { id: userId },
            select: { newapi_system_token_value: true, newapi_system_token_id: true },
        });
        if (winner?.newapi_system_token_value) {
            const winnerId = Number(winner.newapi_system_token_id);
            if (winnerId !== newapiTokenId) {
                await deleteToken(customerAuth, newapiTokenId).catch((err) =>
                    console.warn(`[system-token] orphan cleanup for token ${newapiTokenId} failed:`, err),
                );
            }
            if (indexToken) {
                verifySystemBinding(await getTokenForCustomer(customerAuth, winnerId), binding, user.newapi_user_id);
                await registerCustomerPricingSystemToken({
                    tokenId: winnerId,
                    tokenValue: winner.newapi_system_token_value,
                    userId,
                    publicGroup: 'default',
                    tenantId: user.tenant_id,
                });
            }
            return formatTokenForDisplay(winner.newapi_system_token_value);
        }
        // Defensive: race-lost claim but null on re-read shouldn't happen
        // unless someone wiped the column between updateMany and findUnique.
        throw new PortalSystemTokenError(
            `race-lost claim but value still null after re-fetch (user ${userId})`,
            'persistence_failed',
        );
    }

    if (indexToken)
        await registerCustomerPricingSystemToken({
            tokenId: newapiTokenId,
            tokenValue: realKey,
            userId,
            publicGroup: 'default',
            tenantId: user.tenant_id,
        });
    return formatTokenForDisplay(realKey);
}
