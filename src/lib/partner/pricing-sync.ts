import 'server-only';

import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import {
    getSaleRuleOptions,
    listChannelsForCatalogSync,
    NewApiError,
    patchLLmRoutePricingScopes,
    type LLmRoutePricingScopePatch,
} from '@/lib/newapi/client';
import {
    LLMROUTE_PRICING_RULES_KEY,
    llmroutePricingEnabled,
    parseLLmRoutePricingRules,
    type LLmRoutePricingRules,
    type LLmRoutePricingScope,
} from '@/lib/newapi/llmroute-pricing';
import {
    assertOptionSyncWritable,
    putJsonOptionWithReadback,
    withOptionSyncLock,
} from '@/lib/newapi/user-tier-multiplier';
import {
    GROUP_GROUP_RATIO_KEYS,
    GROUP_RATIO_KEYS,
    SPECIAL_USABLE_KEY,
    USABLE_GROUPS_KEY,
    mirrorRowPresent,
    parseNestedRatioMap,
    parseRatioMap,
    parseSpecialUsable,
    parseUsableGroups,
    sameRatioMaps,
    type NestedRatioMap,
    type RatioMap,
} from '@/lib/pricing-rules/options';
import { PartnerPricingError } from '@/lib/partner/errors';
import { partnerOwnerUserGroup, partnerUserGroup } from '@/lib/partner/group';
import { loadPartnerModelQuotes, loadPartnerNativePriceCells } from '@/lib/partner/model-pricing';
import {
    PARTNER_BILLING_GROUP,
    loadProvisionedPartnerRoutes,
    partnerNativeRouteMatches,
    partnerPolicyRouteMatches,
    partnerRouteKey,
    partnerSharedGroupMatches,
} from '@/lib/partner/native-route';
import { assertPartnerPriceChangeSafe } from './pricing-request-guard';

type SpecialUsable = Record<string, Record<string, string>>;

interface PartnerOptionsPlan {
    ratios: NestedRatioMap;
    special: SpecialUsable;
    policy?: LLmRoutePricingRules;
}

/** Rewrite one partner's private prices and the groups their keys can use. */
export function planPartnerOptions(args: {
    userGroup: string;
    ratios: NestedRatioMap;
    usableGroups: Record<string, string>;
    special: SpecialUsable;
    modelGroups: ReadonlySet<string>;
    native: RatioMap;
}): PartnerOptionsPlan {
    const ratios = cloneNested(args.ratios);
    if (Object.keys(args.native).length) ratios[args.userGroup] = args.native;
    else delete ratios[args.userGroup];

    const special = cloneNested(args.special);
    const hidden = Object.fromEntries(
        Object.keys(args.usableGroups)
            .filter((group) => !args.modelGroups.has(group))
            .sort()
            .map((group) => [`-:${group}`, '']),
    );
    const grants = Object.fromEntries(
        [...Object.keys(args.native), ...args.modelGroups]
            .filter((group) => !Object.hasOwn(args.usableGroups, group))
            .sort()
            .map((group) => [`+:${group}`, group]),
    );
    if (Object.keys(hidden).length || Object.keys(grants).length) special[args.userGroup] = { ...grants, ...hidden };
    else delete special[args.userGroup];
    return { ratios, special };
}

function cloneNested<V>(value: Record<string, Record<string, V>>): Record<string, Record<string, V>> {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, { ...inner }]));
}

interface LiveOptions {
    groupRatio: RatioMap;
    ratios: NestedRatioMap;
    /** dotted 镜像行存在时，写零售率必须两份同写。 */
    mirrored: boolean;
    usableGroups: Record<string, string>;
    special: SpecialUsable;
    policy: LLmRoutePricingRules | null;
    /** 写之前的原文，用于恢复。 */
    raw: Record<string, string>;
}

function optionText(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    return typeof value === 'string' ? value : JSON.stringify(value);
}

async function readLiveOptions(): Promise<LiveOptions> {
    const [options, policyEnabled] = await Promise.all([getSaleRuleOptions(), llmroutePricingEnabled()]);
    const policy = policyEnabled ? parseLLmRoutePricingRules(options) : null;
    const [classic, dotted] = GROUP_GROUP_RATIO_KEYS;
    const ratios = parseNestedRatioMap(options[classic], classic);
    const [groupKey, dottedGroupKey] = GROUP_RATIO_KEYS;
    const groupRatio = parseRatioMap(options[groupKey], groupKey);
    if (
        mirrorRowPresent(options, dottedGroupKey) &&
        !sameRatioMaps(parseRatioMap(options[dottedGroupKey], dottedGroupKey), groupRatio)
    )
        throw new PartnerPricingError('new-api 的分组倍率两份配置不一致，请核对后重新同步。', 409);
    const mirrored = mirrorRowPresent(options, dotted);
    if (mirrored && !sameRatioMaps(parseNestedRatioMap(options[dotted], dotted), ratios)) {
        throw new PartnerPricingError(
            `new-api 的 ${dotted} 与 ${classic} 内容不同，60 秒内存同步后哪份生效不确定。请先在 new-api 让两份一致再保存。`,
            409,
        );
    }
    return {
        groupRatio,
        ratios,
        mirrored,
        policy,
        usableGroups: parseUsableGroups(options[USABLE_GROUPS_KEY]),
        special: parseSpecialUsable(options[SPECIAL_USABLE_KEY]),
        raw: {
            [classic]: optionText(options[classic]) ?? '{}',
            [dotted]: optionText(options[dotted]) ?? '{}',
            [SPECIAL_USABLE_KEY]: optionText(options[SPECIAL_USABLE_KEY]) ?? '{}',
        },
    };
}

/** partner-X 不能和真实的计费分组、可用分组重名，否则代理客户会被当成该分组计费。 */
function assertSafePartnerGroup(userGroup: string, live: LiveOptions): void {
    if (Object.hasOwn(live.groupRatio, userGroup) || Object.hasOwn(live.usableGroups, userGroup)) {
        throw new PartnerPricingError(
            `代理分组 ${userGroup} 已出现在 new-api 的分组倍率或可用分组中，请先在 new-api 删除它。`,
            409,
        );
    }
}

interface PlannedWrite {
    key: string;
    value: string;
    matches: (raw: unknown) => boolean;
}

function plannedWrites(live: LiveOptions, plan: PartnerOptionsPlan): PlannedWrite[] {
    const writes: PlannedWrite[] = [];
    const [classic, dotted] = GROUP_GROUP_RATIO_KEYS;
    if (!sameRatioMaps(live.ratios, plan.ratios)) {
        const value = JSON.stringify(plan.ratios);
        writes.push({
            key: classic,
            value,
            matches: (raw) => sameParsed(() => parseNestedRatioMap(raw, classic), plan.ratios),
        });
        if (live.mirrored)
            writes.push({
                key: dotted,
                value,
                matches: (raw) => sameParsed(() => parseNestedRatioMap(raw, dotted), plan.ratios),
            });
    }
    if (!sameRatioMaps(live.special, plan.special)) {
        writes.push({
            key: SPECIAL_USABLE_KEY,
            value: JSON.stringify(plan.special),
            matches: (raw) => sameParsed(() => parseSpecialUsable(raw), plan.special),
        });
    }
    return writes;
}

function sameParsed(parse: () => unknown, expected: unknown): boolean {
    try {
        return sameRatioMaps(parse(), expected);
    } catch {
        return false;
    }
}

function policyPatches(before: LLmRoutePricingRules | null, after: LLmRoutePricingRules): LLmRoutePricingScopePatch[] {
    if (!before) throw new PartnerPricingError('new-api 的代理模型价格规则尚未初始化。', 503);
    const patches: LLmRoutePricingScopePatch[] = [];
    for (const section of ['groups', 'users'] as const) {
        const oldScopes = before[section] as Record<string, LLmRoutePricingScope>;
        const nextScopes = after[section] as Record<string, LLmRoutePricingScope>;
        for (const key of new Set([...Object.keys(oldScopes), ...Object.keys(nextScopes)])) {
            const oldScope = oldScopes[key];
            const nextScope = nextScopes[key];
            const oldManaged = oldScope?.managed ?? null;
            const nextManaged = nextScope?.managed ?? null;
            if (!sameRatioMaps(oldManaged, nextManaged))
                patches.push({
                    section,
                    key,
                    field: 'managed',
                    before: oldManaged,
                    after: nextManaged,
                });
            const oldTiers = oldScope?.tiers ?? {};
            const nextTiers = nextScope?.tiers ?? {};
            for (const tier of new Set([...Object.keys(oldTiers), ...Object.keys(nextTiers)])) {
                const oldValue = oldTiers[tier] ?? null;
                const nextValue = nextTiers[tier] ?? null;
                if (sameRatioMaps(oldValue, nextValue)) continue;
                patches.push({
                    section,
                    key,
                    field: 'tier',
                    tier,
                    before: oldValue,
                    after: nextValue,
                });
            }
        }
    }
    return patches;
}

function reversePolicyPatches(changes: LLmRoutePricingScopePatch[]) {
    return changes.map((change) => ({ ...change, before: change.after, after: change.before }));
}

function policyPatchesMatch(rules: LLmRoutePricingRules, changes: LLmRoutePricingScopePatch[]) {
    return changes.every((change) => {
        const scope = rules[change.section][change.key];
        const actual = change.field === 'managed' ? (scope?.managed ?? null) : (scope?.tiers[change.tier!] ?? null);
        return sameRatioMaps(actual, change.after);
    });
}

function isPolicyScopeConflict(error: unknown): boolean {
    return (
        error instanceof NewApiError &&
        error.status === 409 &&
        error.endpoint === 'PATCH /api/option/llmroute_pricing/scopes' &&
        error.payload !== null &&
        typeof error.payload === 'object' &&
        'code' in error.payload &&
        error.payload.code === 'LLMROUTE_PRICING_SCOPE_CONFLICT'
    );
}

async function restorePolicyPatches(changes: LLmRoutePricingScopePatch[], operation: string): Promise<void> {
    if (!changes.length) return;
    try {
        await assertOptionSyncWritable();
        await patchLLmRoutePricingScopes(reversePolicyPatches(changes), 30_000);
    } catch (err) {
        const details = {
            operation,
            option: LLMROUTE_PRICING_RULES_KEY,
            error: err instanceof Error ? err.message : String(err),
        };
        if (isPolicyScopeConflict(err)) {
            console.warn('[partner-pricing] 恢复代理模型价格遇到并发变更，保留当前规则，待重新对账', details);
        } else {
            console.error('[partner-pricing] CRITICAL 恢复 new-api 代理模型价格失败，需人工核对', details);
        }
    }
}

/** Restore only options that still match this publication. Keep a concurrent change for the next reconciliation. */
async function restoreOptions(live: LiveOptions, writes: PlannedWrite[], operation: string): Promise<void> {
    for (const write of [...writes].reverse()) {
        const { key } = write;
        const matchesOriginal = (raw: unknown) =>
            key === SPECIAL_USABLE_KEY
                ? sameParsed(() => parseSpecialUsable(raw), live.special)
                : sameParsed(() => parseNestedRatioMap(raw, key), live.ratios);
        try {
            const current = (await getSaleRuleOptions())[key];
            if (matchesOriginal(current)) continue;
            if (!write.matches(current)) {
                console.warn('[partner-pricing] 恢复 new-api 配置遇到并发变更，保留当前配置，待重新对账', {
                    operation,
                    option: key,
                });
                continue;
            }
            await putJsonOptionWithReadback({
                key,
                value: live.raw[key],
                operation: `${operation}:restore:${key}`,
                matches: matchesOriginal,
            });
            if (!matchesOriginal((await getSaleRuleOptions())[key])) throw new Error('恢复配置后回读不一致');
        } catch (err) {
            console.error('[partner-pricing] CRITICAL 恢复 new-api 配置失败，需人工核对', {
                operation,
                option: key,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
}

/** 写 new-api 并回读。返回恢复函数；任何一步失败都会先恢复再抛错。 */
async function writePartnerOptions(
    live: LiveOptions,
    plan: PartnerOptionsPlan,
    operation: string,
): Promise<() => Promise<void>> {
    const writes = plannedWrites(live, plan);
    const policyChanges = plan.policy ? policyPatches(live.policy, plan.policy) : [];
    const attempted: PlannedWrite[] = [];
    let policyAttempted = false;
    const restore = async () => {
        if (policyAttempted) await restorePolicyPatches(policyChanges, operation);
        await restoreOptions(live, attempted, operation);
    };
    if (!writes.length && !policyChanges.length) return restore;
    try {
        for (const write of writes) {
            // 先记下再发请求：超时的写可能已经在 new-api 生效。
            attempted.push(write);
            await putJsonOptionWithReadback({
                key: write.key,
                value: write.value,
                operation: `${operation}:${write.key}`,
                matches: write.matches,
            });
        }
        const after = await getSaleRuleOptions();
        if (writes.some((write) => !write.matches(after[write.key]))) {
            throw new PartnerPricingError('new-api 未按预期保存代理价格，同步待重试，请核对当前配置。', 502);
        }
        if (policyChanges.length) {
            await assertOptionSyncWritable();
            // A lost response can follow a committed PATCH, but a scope conflict rejects the entire transaction.
            policyAttempted = true;
            try {
                await patchLLmRoutePricingScopes(policyChanges, 30_000);
            } catch (err) {
                if (isPolicyScopeConflict(err)) policyAttempted = false;
                throw err;
            }
            const checked = parseLLmRoutePricingRules(await getSaleRuleOptions());
            if (!policyPatchesMatch(checked, policyChanges))
                throw new PartnerPricingError('new-api 未按预期保存代理模型价格，同步待重试，请核对当前配置。', 502);
        }
    } catch (err) {
        await restore();
        throw err;
    }
    return restore;
}

/** 平台启用中的档次 key → new-api 计费分组。代理只能被开放平台的档次。 */
export async function loadPlatformBillingGroups(): Promise<Map<string, string>> {
    const groups = await prisma.channelGroup.findMany({
        where: { tenant_id: PLATFORM_TENANT_ID, enabled: true },
        select: { key: true, newapi_group: true },
    });
    return new Map(groups.map((group) => [group.key, group.newapi_group]));
}

async function retainTaskGroups(
    db: Prisma.TransactionClient,
    tenantId: string,
    live: LiveOptions,
    plan: PartnerOptionsPlan,
) {
    const tasks = await db.partnerRequest.groupBy({
        where: { tenant_id: tenantId, task_id: { not: null } },
        by: ['owner_call', 'billing_group'],
    });
    for (const { owner_call, billing_group } of tasks) {
        if (
            !(live.groupRatio[billing_group] > 0) ||
            (!PARTNER_BILLING_GROUP.test(billing_group) && !plan.policy) ||
            (PARTNER_BILLING_GROUP.test(billing_group) && Object.hasOwn(live.usableGroups, billing_group))
        )
            continue;
        const userGroup = owner_call ? partnerOwnerUserGroup(tenantId) : partnerUserGroup(tenantId);
        const permission = (plan.special[userGroup] ??= {});
        delete permission[`-:${billing_group}`];
        permission[`+:${billing_group}`] = billing_group;
    }
}

/**
 * 公开分组里一个代理客户分组只能有一个倍率。优先取继承档次零售价（默认零售价或零售加价）的模型：
 * 它们一致才发布，单模型零售价不同的模型不发布；都设了单模型零售价时，只有全部一致才发布。
 */
function sharedCustomerRatio({ inherited, overridden }: { inherited: Set<number>; overridden: Set<number> }) {
    const candidates = inherited.size ? inherited : overridden;
    return candidates.size === 1 ? [...candidates][0] : null;
}

function setPolicyPrice(scope: LLmRoutePricingScope, group: string, model: string, condition: string, ratio: number) {
    const tier = (scope.tiers[group] ??= { models: {} });
    const models = (tier.models ??= {});
    const rule = (models[model] ??= {});
    if (condition) (rule.conditions ??= {})[condition] = ratio;
    else rule.ratio = ratio;
}

/** Publish exact model conditions for this tenant while preserving all unrelated policy scopes. */
async function planPolicyPrices(tenantId: string, live: LiveOptions, policy: LLmRoutePricingRules) {
    const cells = await loadPartnerNativePriceCells(tenantId, true);
    const channels = cells.length ? await listChannelsForCatalogSync() : [];
    const customerGroup = partnerUserGroup(tenantId);
    const ownerGroup = partnerOwnerUserGroup(tenantId);
    const customer: LLmRoutePricingScope = { managed: true, tiers: {} };
    const owner: LLmRoutePricingScope = { managed: true, tiers: {} };
    for (const cell of cells) {
        if (
            !partnerPolicyRouteMatches({
                group: cell.sourceGroup,
                model: cell.model,
                condition: cell.condition,
                channelIds: cell.sourceChannelIds,
                channels,
                groupRatio: live.groupRatio,
            })
        )
            continue;
        if (cell.owner != null && cell.owner > 0)
            setPolicyPrice(owner, cell.sourceGroup, cell.model, cell.condition, cell.owner);
        if (cell.retail != null && cell.retail > 0)
            setPolicyPrice(customer, cell.sourceGroup, cell.model, cell.condition, cell.retail);
    }
    assertSafePartnerGroup(customerGroup, live);
    assertSafePartnerGroup(ownerGroup, live);
    const customerPlan = planPartnerOptions({
        userGroup: customerGroup,
        native: {},
        modelGroups: new Set(Object.keys(customer.tiers)),
        ratios: live.ratios,
        usableGroups: live.usableGroups,
        special: live.special,
    });
    const plan = planPartnerOptions({
        userGroup: ownerGroup,
        native: {},
        modelGroups: new Set(Object.keys(owner.tiers)),
        usableGroups: live.usableGroups,
        ...customerPlan,
    });
    return {
        ...plan,
        policy: {
            ...policy,
            groups: { ...policy.groups, [customerGroup]: customer, [ownerGroup]: owner },
        },
    };
}

async function planNativePrices(tenantId: string, live: LiveOptions): Promise<PartnerOptionsPlan> {
    if (live.policy) return planPolicyPrices(tenantId, live, live.policy);
    const routes = loadProvisionedPartnerRoutes();
    const cells = await loadPartnerNativePriceCells(tenantId, false);
    const channels = cells.length ? await listChannelsForCatalogSync() : [];
    const owner: RatioMap = {};
    const customer: RatioMap = {};
    const ownerGroups = new Set<string>();
    const customerGroups = new Set<string>();
    const sharedRetail = new Map<string, { inherited: Set<number>; overridden: Set<number> }>();
    for (const cell of cells) {
        const route = routes.get(partnerRouteKey(cell.groupKey, cell.model, cell.condition));
        const billingGroup = route
            ? partnerNativeRouteMatches({
                  ...cell,
                  route,
                  channels,
                  groupRatio: live.groupRatio,
                  usableGroups: live.usableGroups,
              })
                ? route.billingGroup
                : null
            : cell.shared &&
                partnerSharedGroupMatches({
                    group: cell.sourceGroup,
                    model: cell.model,
                    channelIds: cell.sourceChannelIds,
                    channels,
                    groupRatio: live.groupRatio,
                })
              ? cell.sourceGroup
              : null;
        if (!billingGroup) continue;
        if (cell.owner !== null && cell.owner > 0) {
            owner[billingGroup] = cell.owner;
            ownerGroups.add(cell.sourceGroup);
        }
        if (cell.retail === null || !(cell.retail > 0)) continue;
        if (route) {
            customer[billingGroup] = cell.retail;
            customerGroups.add(cell.sourceGroup);
            continue;
        }
        const entry = sharedRetail.get(billingGroup) ?? { inherited: new Set(), overridden: new Set() };
        (cell.inherited ? entry.inherited : entry.overridden).add(cell.retail);
        sharedRetail.set(billingGroup, entry);
    }
    for (const [group, values] of sharedRetail) {
        const ratio = sharedCustomerRatio(values);
        if (ratio === null) continue;
        customer[group] = ratio;
        customerGroups.add(group);
    }
    const userGroup = partnerUserGroup(tenantId);
    const ownerGroup = partnerOwnerUserGroup(tenantId);
    assertSafePartnerGroup(userGroup, live);
    assertSafePartnerGroup(ownerGroup, live);
    const customerPlan = planPartnerOptions({
        userGroup,
        native: customer,
        modelGroups: customerGroups,
        ratios: live.ratios,
        usableGroups: live.usableGroups,
        special: live.special,
    });
    return planPartnerOptions({
        userGroup: ownerGroup,
        native: owner,
        modelGroups: ownerGroups,
        usableGroups: live.usableGroups,
        ...customerPlan,
    });
}

/** Publish the two native user-group rows with new requests paused for this partner. */
export function resyncPartnerPricing(tenantId: string): Promise<boolean> {
    return withOptionSyncLock(async () => {
        const live = await readLiveOptions();
        const plan = await planNativePrices(tenantId, live);
        await retainTaskGroups(prisma, tenantId, live, plan);
        const tenant = await prisma.tenant.findUniqueOrThrow({
            where: { id: tenantId },
            select: { partner_price_sync_pending: true },
        });
        const policyChanged = plan.policy && policyPatches(live.policy, plan.policy).length > 0;
        if (!tenant.partner_price_sync_pending && !policyChanged && !plannedWrites(live, plan).length) return false;
        const revision = await prisma.$transaction(async (tx) => {
            const row = await tx.tenant.update({
                where: { id: tenantId },
                data: {
                    partner_price_sync_pending: true,
                    ...(tenant.partner_price_sync_pending ? {} : { price_revision: { increment: 1 } }),
                },
                select: { price_revision: true },
            });
            await assertPartnerPriceChangeSafe(tx, tenantId);
            // A task submitted since the preflight can acquire a verified consume event before the tenant lock.
            await retainTaskGroups(tx, tenantId, live, plan);
            return row.price_revision;
        });
        await writePartnerOptions(live, plan, 'partner-model-resync');
        const updated = await prisma.tenant.updateMany({
            where: { id: tenantId, price_revision: revision, partner_price_sync_pending: true },
            data: { partner_price_sync_pending: false },
        });
        if (updated.count !== 1) throw new PartnerPricingError('代理价格版本已变更，请重新核对同步状态。', 409);
        return true;
    });
}

const PARTNER_GROUP_PATTERN = /^partner-(?:owner-)?([0-9a-f]{32})$/;

function tenantIdFromPartnerGroup(group: string): string | null {
    const hex = PARTNER_GROUP_PATTERN.exec(group)?.[1];
    if (!hex) return null;
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 平台新增可用分组后，代理客户会看到它。先不持锁比对，只有不一致的代理才持锁重写。
 * 返回重写过的代理租户；单个代理失败只记日志，不影响其他代理。
 */
export async function reconcilePartnerPricing(excludedTiers: ReadonlySet<'A' | 'B'> = new Set()): Promise<string[]> {
    const live = await readLiveOptions();
    const fromOptions = [
        ...Object.keys(live.ratios),
        ...Object.keys(live.special),
        ...Object.keys(live.policy?.groups ?? {}),
    ]
        .map(tenantIdFromPartnerGroup)
        .filter((id): id is string => id !== null);
    const [priced, modelPriced, groupPriced, partners] = await Promise.all([
        prisma.partnerGroupPrice.findMany({ distinct: ['tenant_id'], select: { tenant_id: true } }),
        prisma.partnerModelPrice.findMany({ distinct: ['tenant_id'], select: { tenant_id: true } }),
        prisma.partnerModelGroupDefault.findMany({ distinct: ['tenant_id'], select: { tenant_id: true } }),
        prisma.tenant.findMany({
            where: { OR: [{ partner_owner_id: { not: null } }, { partner_price_sync_pending: true }] },
            select: { id: true },
        }),
    ]);
    const candidates = [
        ...new Set([
            ...priced.map((row) => row.tenant_id),
            ...modelPriced.map((row) => row.tenant_id),
            ...groupPriced.map((row) => row.tenant_id),
            ...fromOptions,
            ...partners.map((row) => row.id),
        ]),
    ];
    if (!candidates.length) return [];
    const tenants = await prisma.tenant.findMany({
        where: {
            id: { in: candidates.filter((id) => id !== PLATFORM_TENANT_ID) },
            ...(excludedTiers.size > 0 && { partner_wholesale_tier: { notIn: [...excludedTiers] } }),
        },
        select: { id: true },
    });
    const rewritten: string[] = [];
    for (const { id } of tenants) {
        try {
            if (await resyncPartnerPricing(id)) rewritten.push(id);
        } catch (err) {
            const details = { tenantId: id, error: err instanceof Error ? err.message : String(err) };
            if (isPolicyScopeConflict(err)) {
                console.warn('[partner-pricing] 代理配置并发变更，保留同步待处理状态，下轮重新对账', details);
            } else {
                console.error('[partner-pricing] 代理配置对账失败', details);
            }
        }
    }
    return rewritten;
}

/** 该代理已开放（有零售率）的 new-api 计费分组。 */
export async function openPartnerGroups(tenantId: string): Promise<Set<string>> {
    const [quotes, billingGroups] = await Promise.all([loadPartnerModelQuotes(tenantId), loadPlatformBillingGroups()]);
    return new Set([...billingGroups].filter(([tier]) => quotes.openTiers.has(tier)).map(([, group]) => group));
}
