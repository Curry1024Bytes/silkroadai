/**
 * Chat UI — server-authoritative model → routing-group resolver.
 *
 * Why
 * ---
 * new-api groups are pricing tiers (GroupRatio: default 1×, official 2.46×,
 * official-gpt 7.29×). A customer's default-group token can only route models
 * served by a `default`-group channel; models that live ONLY in a pricier
 * group (e.g. `claude-fable-5` in the `official` channel) 503 under `default`.
 *
 * To let the chat reach every model at the correct per-group price, the
 * stream route resolves each model's group HERE (server-side, not trusting
 * the client) and asks for a system token pinned to that group
 * (getOrCreateSystemToken(userId, group)).
 *
 * Group choice = the CHEAPEST group (lowest GroupRatio) that has an enabled
 * channel serving the model — mirrors new-api's own "auto" routing. So a
 * model available in both `default` and `official` routes `default` (1×);
 * an `official`-only model routes `official` (2.46×). Unknown / unmapped
 * models are unresolved and the caller fails closed; inventing `default`
 * can route through a nonexistent or wrong-priced group.
 *
 * Built from `listChannels()` + the `GroupRatio` option, then intersected
 * with the tenant's enabled, validated Portal ChannelGroup topology. Cached
 * per tenant. Never throws — on any upstream/topology hiccup callers receive
 * the last good map for that same tenant (or an empty map).
 *
 * Server-only.
 */
import 'server-only';
import { listChannels, getOption } from '@/lib/newapi/client';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { listEnabledChannelGroups } from '@/lib/channel-group';
import { prisma } from '@/lib/db';
import { isPartnerTenant } from '@/lib/partner/group';
import { loadPartnerModelQuotes } from '@/lib/partner/model-pricing';

export interface ModelGroupInfo {
    /** Cheapest group serving the model. */
    group: string;
    /** That group's GroupRatio (absolute, e.g. 1 / 2.4615 / 7.2913). */
    ratio?: number;
    /** ratio relative to the default group (>1 ⇒ premium). For the picker badge. */
    multiplier?: number;
    /** In Studio each enabled tariff is independently selectable, including fixed-price offers. */
    choices?: { group: string; name: string; tier: string }[];
}

interface ModelGroupCache {
    at: number;
    map: Map<string, ModelGroupInfo>;
}

const TTL_MS = 60_000;
const cacheByTenant = new Map<string, ModelGroupCache>();

function parseRatios(raw: string | null): Record<string, number> {
    if (!raw) return {};
    try {
        const obj = JSON.parse(raw);
        if (obj && typeof obj === 'object') {
            const out: Record<string, number> = {};
            for (const [k, v] of Object.entries(obj)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
            return out;
        }
    } catch {
        /* malformed option — treat as no ratios */
    }
    return {};
}

function csv(v: unknown): string[] {
    return String(v ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
}

async function build(tenantId: string | null, studio = false): Promise<Map<string, ModelGroupInfo>> {
    const [channels, ratioRaw, portalGroups] = await Promise.all([
        listChannels(),
        getOption('GroupRatio'),
        listEnabledChannelGroups(tenantId),
    ]);
    const ratios = parseRatios(ratioRaw);
    const allowedGroups = new Set(portalGroups.map((group) => group.newapi_group));
    const allowedRatios = portalGroups
        .map((group) => ratios[group.newapi_group])
        .filter((ratio): ratio is number => Number.isFinite(ratio) && ratio > 0);
    const portalDefault = portalGroups.find((group) => group.is_default)?.newapi_group;
    const defaultRatio =
        (portalDefault ? ratios[portalDefault] : undefined) ??
        (allowedRatios.length > 0 ? Math.min(...allowedRatios) : 1);

    // model → set of groups served by an ENABLED channel.
    const modelToGroups = new Map<string, Set<string>>();
    for (const ch of channels) {
        if ((ch.status as number) !== 1) continue; // 1 = enabled
        const groups = csv(ch.group);
        if (groups.length === 0) continue;
        for (const model of csv(ch.models)) {
            let set = modelToGroups.get(model);
            if (!set) {
                set = new Set<string>();
                modelToGroups.set(model, set);
            }
            for (const g of groups) {
                if (allowedGroups.has(g)) set.add(g);
            }
        }
    }

    const ratioOf = (g: string): number => ratios[g] ?? Number.POSITIVE_INFINITY;

    const map = new Map<string, ModelGroupInfo>();
    for (const [model, groups] of modelToGroups) {
        let bestGroup: string | null = null;
        let bestRatio = Number.POSITIVE_INFINITY;
        for (const g of groups) {
            const r = ratioOf(g);
            // Lower ratio wins; on a tie prefer the tenant's configured default group.
            if (r < bestRatio || (r === bestRatio && g === portalDefault)) {
                bestRatio = r;
                bestGroup = g;
            }
        }
        if (!bestGroup || !Number.isFinite(bestRatio)) continue; // no priced live group → unresolved, fail closed
        map.set(model, {
            group: bestGroup,
            ratio: bestRatio,
            multiplier: defaultRatio > 0 ? bestRatio / defaultRatio : 1,
            ...(studio && {
                choices: portalGroups
                    .filter((tier) => groups.has(tier.newapi_group) && Number.isFinite(ratioOf(tier.newapi_group)))
                    .map((tier) => ({ group: tier.newapi_group, name: tier.display_name, tier: tier.key })),
            }),
        });
    }
    return map;
}

async function buildPartnerMap(
    tenantId: string,
    userId?: string,
    studio = false,
): Promise<Map<string, ModelGroupInfo>> {
    const tenant = await prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { partner_owner_id: true, status: true },
    });
    if (tenant?.status !== 'active') return new Map();

    const [quotes, tiers] = await Promise.all([
        loadPartnerModelQuotes(tenantId, { forOwner: !!userId && tenant.partner_owner_id === userId }),
        listEnabledChannelGroups(PLATFORM_TENANT_ID),
    ]);
    const byTier = new Map(tiers.map((tier) => [tier.key, tier]));
    const map = new Map<string, ModelGroupInfo>();
    for (const key of quotes.prices.keys()) {
        const [model, tierKey] = key.split('\u0000');
        const tier = byTier.get(tierKey);
        if (!tier) continue;
        const ratio = quotes.ratios.get(key);
        const current = map.get(model);
        const candidateRate = ratio ?? Number.POSITIVE_INFINITY;
        const currentRate = current?.ratio ?? Number.POSITIVE_INFINITY;
        if (!current || candidateRate < currentRate || (candidateRate === currentRate && tier.is_default)) {
            map.set(model, { group: tier.newapi_group, ratio, ...(studio && { choices: current?.choices ?? [] }) });
        }
        if (studio)
            map.get(model)?.choices?.push({ group: tier.newapi_group, name: tier.display_name, tier: tier.key });
    }
    return map;
}

/** Platform mappings use the last good channel topology. Partner mappings require live prices. */
export async function getModelGroupMap(
    tenantId: string | null = null,
    userId?: string,
    mode: 'auto' | 'studio' = 'auto',
): Promise<Map<string, ModelGroupInfo>> {
    if (isPartnerTenant(tenantId)) {
        try {
            return await buildPartnerMap(tenantId, userId, mode === 'studio');
        } catch (err) {
            console.warn('[model-groups] partner build failed:', err);
            return new Map();
        }
    }
    // The hosted catalog already has a workspace cache. Never use a stale group's
    // automatic fallback when validating an explicit choice for a new submission.
    if (mode === 'studio') return build(tenantId, true);
    const cacheKey = tenantId ?? PLATFORM_TENANT_ID;
    const cache = cacheByTenant.get(cacheKey);
    const now = Date.now();
    if (cache && now - cache.at < TTL_MS) return cache.map;
    try {
        const map = await build(tenantId);
        cacheByTenant.set(cacheKey, { at: now, map });
        return map;
    } catch (err) {
        console.warn('[model-groups] build failed:', err);
        return cache?.map ?? new Map();
    }
}

/**
 * Server-authoritative routing group for a model. Unknown / unmapped → null.
 * NEVER invents a default group.
 */
export async function resolveModelGroup(
    model: string,
    tenantId: string | null = null,
    userId?: string,
): Promise<string | null> {
    const map = await getModelGroupMap(tenantId, userId);
    return map.get(model)?.group ?? null;
}

/** Test seam: drop the cache between unit tests. */
export function _resetModelGroupCacheForTest(): void {
    cacheByTenant.clear();
}
