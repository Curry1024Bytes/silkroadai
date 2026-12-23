import { tenantPageTitle } from '@/lib/tenant/metadata';
/**
 * /keys — API Keys list + create + revoke + reveal.
 *
 * Layout has already auth-gated; we just need the user.id to scope the
 * Prisma list query. Revoked keys (status != 'active') are filtered out
 * server-side so they never reach the UI.
 *
 * The full token_value is intentionally NOT shipped here — only an
 * obfuscated mask. The UI fetches the real sk- on demand via
 * /api/portal/keys/[id]/key, which performs its own auth + ownership check.
 */
import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth/session';
import { prisma } from '@/lib/db';
import { getTokenUsageWithCache } from '@/lib/newapi/token-usage';
import { quotaToCny } from '@/lib/newapi/quota-units';
import { formatTokenForDisplay } from '@/lib/newapi/token-format';
import { restrictGroupsForUser } from '@/lib/channel-group';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { customerApiOrigin } from '@/lib/partner/api-domain';
import { isPartnerTenant } from '@/lib/partner/group';
import { loadCustomerTierOptions } from '@/lib/partner/tiers';
import { getVerifiedEffectiveGroupRatios } from '@/lib/newapi/effective-group-ratios';
import { getTokenMetaForCustomer, expiredTimeToIso } from '@/lib/newapi/token-meta';
import { keyQuotaLimitsEnabled } from '@/lib/keys/quota-policy';
import { getCustomerProvisioningStatus } from '@/lib/auth/customer-provisioning-queue';
import { summarizeCustomerOfficialTiers } from '@/lib/customer-pricing/presentation';
import { getLocale } from '@/lib/i18n/server';
import { pickMessages } from '@/lib/i18n';
import { keysMessages } from '@/lib/i18n/messages/keys';
import { KeysList, type KeyRow } from './keys-list';
import { KeysSnippetsPanel } from './keys-snippets-panel';

export const dynamic = 'force-dynamic';
export async function generateMetadata() {
    return { title: await tenantPageTitle(pickMessages(keysMessages, await getLocale()).pageTitle) };
}

async function getSessionUser() {
    const h = await headers();
    const cookie = h.get('cookie') || '';
    const req = new NextRequest('http://internal/keys', {
        method: 'GET',
        headers: { cookie },
    });
    return getCurrentUser(req);
}

/** Mask a sk-xxxx-looking string as `sk-xxxx****yyyy`. Defensive: if the
 *  value is shorter than the prefix+suffix we'd reveal, fully mask it. */
function maskKey(value: string): string {
    if (value.length <= 12) return '*'.repeat(Math.max(8, value.length));
    return `${value.slice(0, 7)}****${value.slice(-4)}`;
}

export default async function KeysPage() {
    const user = await getSessionUser();
    const m = pickMessages(keysMessages, await getLocale());
    // Layout already gated; null branch only to satisfy TS narrowing.
    if (!user) return null;
    const partnerAccount = isPartnerTenant(user.tenant_id);

    const [tokens, provisioningStatus] = await Promise.all([
        prisma.newApiToken.findMany({
            where: { user_id: user.id, status: 'active' },
            orderBy: { created_at: 'asc' },
            select: {
                id: true,
                key_alias: true,
                newapi_token_value: true,
                newapi_token_id: true,
                tier: true,
                created_at: true,
                // 2026-08-15:把 60s 行缓存的两列一并捞出来传给 getTokenUsageWithCache,
                // 省掉它内部对【刚查过的同一行】再做一次 findUnique(N 个 key = N 次多余往返)。
                cached_used_quota: true,
                cached_used_at: true,
            },
        }),
        getCustomerProvisioningStatus(user.id).catch((err) => {
            console.warn(`[keys] provisioning status fetch failed for user ${user.id}:`, err);
            return null;
        }),
    ]);

    // W6 D4: parallel per-token usage fetch,每 token 走各自的 60s 行缓存
    // (⚠️ 不是批量合并的,冷缓存时是 N 发上游,见 token-usage.ts 头注释)。
    // 单个 token 失败只影响该行快照(记 warn + 该行不显示用量)。
    // 2026-08-15:档次/倍率两项本来串在这段之后白等一个 RTT,一并并到这里。
    const customerAuth =
        user.newapi_user_id != null && user.newapi_access_token
            ? { accessToken: user.newapi_access_token, userId: user.newapi_user_id }
            : null;
    const [usageSnaps, tierOptions, effective, meta, officialPricing] = await Promise.all([
        Promise.all(
            tokens.map(async (t) => {
                if (user.newapi_user_id == null) return null;
                try {
                    return await getTokenUsageWithCache({
                        prismaTokenId: t.id,
                        newapiUserId: user.newapi_user_id,
                        newapiTokenId: t.newapi_token_id,
                        cachedRow: { cached_used_quota: t.cached_used_quota, cached_used_at: t.cached_used_at },
                    });
                } catch (err) {
                    console.warn(`[keys] usage fetch failed for token ${t.id}:`, err);
                    return null;
                }
            }),
        ),
        loadCustomerTierOptions(user.tenant_id, user.id).catch((err) => {
            console.error('[keys] invalid channel-group topology; disabling key creation', err);
            return {
                groups: [],
                configuredKey: null,
                forOwner: null,
                partnerTenant: partnerAccount,
                partnerMultipliers: undefined,
            };
        }),
        partnerAccount
            ? Promise.resolve(null)
            : getVerifiedEffectiveGroupRatios(user).catch(() => {
                  console.warn('[keys] customer ratios unavailable; hiding native multiplier badges');
                  return null;
              }),
        customerAuth ? getTokenMetaForCustomer(customerAuth) : Promise.resolve(null),
        partnerAccount
            ? Promise.resolve(new Map())
            : summarizeCustomerOfficialTiers(user.id).catch(() => {
                  console.warn('[keys] official customer prices unavailable; showing verification warning');
                  return null;
              }),
    ]);

    const { groups: tierGroupsRaw, configuredKey, forOwner, partnerTenant, partnerMultipliers } = tierOptions;
    const newApiGroupByTier = new Map(tierGroupsRaw.map((group) => [group.key, group.newapi_group]));
    const groupLabels = new Map(
        tierGroupsRaw.map((group) => [
            group.key,
            { newapi_group: group.newapi_group, display_name: group.display_name },
        ]),
    );
    const historicalTiers = [...new Set(tokens.map((token) => token.tier).filter((tier) => !groupLabels.has(tier)))];
    if (historicalTiers.length) {
        const groups = await prisma.channelGroup
            .findMany({
                where: {
                    tenant_id: isPartnerTenant(user.tenant_id)
                        ? PLATFORM_TENANT_ID
                        : (user.tenant_id ?? PLATFORM_TENANT_ID),
                    key: { in: historicalTiers },
                },
                select: { key: true, newapi_group: true, display_name: true },
            })
            .catch(() => []);
        for (const group of groups) groupLabels.set(group.key, group);
    }

    const rows: KeyRow[] = tokens.map((t, i) => {
        const snap = usageSnaps[i];
        const tokenMeta = meta?.get(t.newapi_token_id);
        return {
            id: t.id,
            key_alias: t.key_alias,
            // W7 D4 PR-H Tier A: stored value is the bare 48-char id;
            // wire format requires `sk-` prefix. Apply at the display
            // boundary so the masked output reads `sk-XXXX****YYYY`
            // matching the customer's expectation when they paste into
            // their `Authorization: Bearer …` header.
            masked_key: maskKey(formatTokenForDisplay(t.newapi_token_value)),
            created_at: t.created_at.toISOString(),
            // BigInt → number is safe here: even a power user burning
            // 10^15 quota a year is well within Number.MAX_SAFE_INTEGER.
            // Pass null for failed lookups so UI can hide the row's
            // usage line gracefully.
            used_quota: snap ? Number(snap.used_quota) : null,
            // ¥ computed server-side; keys-list is a client island (server-only FX env).
            usedCny: snap ? quotaToCny(Number(snap.used_quota)) : null,
            last_used_at: snap?.last_used_at ? snap.last_used_at.toISOString() : null,
            tier: t.tier,
            group_name: groupLabels.get(t.tier)?.newapi_group,
            group_description: groupLabels.get(t.tier)?.display_name,
            effective_ratio: partnerTenant
                ? (partnerMultipliers?.[t.tier]?.multiplier ?? null)
                : officialPricing === null || officialPricing.has(t.tier)
                  ? null
                  : (effective?.ratios[newApiGroupByTier.get(t.tier) ?? ''] ?? null),
            official_pricing: partnerTenant ? undefined : officialPricing?.get(t.tier),
            self_use_pricing:
                forOwner === true
                    ? (partnerMultipliers?.[t.tier] ?? { multiplier: null, model_specific: false, verified: false })
                    : undefined,
            partner_retail_pricing:
                partnerTenant && forOwner === false
                    ? (partnerMultipliers?.[t.tier] ?? { multiplier: null, model_specific: false, verified: false })
                    : undefined,
            partner_pricing_unavailable: partnerTenant && forOwner == null,
            meta_available: !!tokenMeta,
            upstream_status: tokenMeta?.status ?? null,
            requires_reactivation: tokenMeta != null && tokenMeta.status !== 1,
            quota_unlimited: tokenMeta?.unlimited_quota ?? null,
            remainCny: tokenMeta && !tokenMeta.unlimited_quota ? quotaToCny(tokenMeta.remain_quota) : null,
            expires_at: tokenMeta ? expiredTimeToIso(tokenMeta.expired_time) : null,
        };
    });

    // P3: enabled 档次(低价号池 / 官方稳定)供建 key 时单选。数据驱动 —
    // 客户 tenant 下 enabled 的 ChannelGroup,再按 per-customer 白名单收窄
    // (allowed_tier_keys 非空 → 只显示这些档;空 → 全部)。
    // 倍率与 new-api 自家分组下拉的「Nx 倍率」徽章同源(GroupRatio,60s 缓存);
    // new-api 不可达时降级为 null(下拉不显示徽章,不阻塞建 key)。
    // 两者的 fetch 已并进上面的 Promise.all,这里只做纯内存的收窄/拼装。
    const tierGroups = restrictGroupsForUser(tierGroupsRaw, user.allowed_tier_keys);
    // Never expose a disallowed or unavailable partner preference to the browser.
    const defaultTierKey =
        configuredKey == null ? undefined : (tierGroups.find((g) => g.key === configuredKey)?.key ?? null);
    const tiers = tierGroups.map((g) => ({
        key: g.key,
        display_name: g.display_name,
        description: g.description,
        is_default: configuredKey == null ? g.is_default : g.key === configuredKey,
        newapi_group: g.newapi_group,
        ratio: partnerTenant
            ? (partnerMultipliers?.[g.key]?.multiplier ?? null)
            : officialPricing === null || officialPricing.has(g.key)
              ? null
              : (effective?.ratios[g.newapi_group] ?? null),
        listRatio: effective?.listRatios[g.newapi_group] ?? null,
        special: effective?.special.has(g.newapi_group) ?? false,
        official_pricing: partnerTenant ? undefined : officialPricing?.get(g.key),
        self_use_pricing:
            forOwner === true
                ? (partnerMultipliers?.[g.key] ?? { multiplier: null, model_specific: false, verified: false })
                : undefined,
        partner_retail_pricing:
            partnerTenant && forOwner === false
                ? (partnerMultipliers?.[g.key] ?? { multiplier: null, model_specific: false, verified: false })
                : undefined,
        partner_pricing_unavailable: partnerTenant && forOwner == null,
    }));

    const provisioning = {
        status: provisioningStatus?.status ?? null,
        nextAttemptAt: provisioningStatus?.nextAttemptAt?.toISOString() ?? null,
        // A usable linkage is the source of truth for whether key operations
        // can proceed. The queue status remains visible when a completed job
        // has not yet produced that linkage.
        ready: customerAuth !== null,
    } as const;

    return (
        <section className="space-y-6">
            <div>
                <p className="m-0 mb-1 text-xs font-semibold text-portal-gold">ACCESS</p>
                <h1 className="m-0 text-[28px] font-semibold leading-tight text-portal-ink">API Keys</h1>
                <p className="m-0 mt-2 max-w-3xl text-sm leading-relaxed text-portal-muted">{m.subtitle}</p>
            </div>
            <KeysList
                key={provisioning.ready ? 'ready' : 'provisioning'}
                initialRows={rows}
                tiers={tiers}
                defaultTierKey={defaultTierKey}
                quotaLimitsEnabled={keyQuotaLimitsEnabled()}
                provisioning={provisioning}
                officialPricingUnavailable={!partnerTenant && officialPricing === null}
            />
            {/* W7 D4 PR-R Item C — unified 调用示例 panel below the
             *  keys table replaces the per-row KeyHowtoPanel that PR-G
             *  used to stitch into each row. Static `YOUR_API_KEY`
             *  placeholder + curl / Python / Node tabs. */}
            <KeysSnippetsPanel origin={await customerApiOrigin(user.tenant_id)} />
        </section>
    );
}
