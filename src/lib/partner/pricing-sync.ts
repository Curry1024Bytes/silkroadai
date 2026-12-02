import 'server-only';

import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { getSaleRuleOptions, listChannelsForCatalogSync, putOption } from '@/lib/newapi/client';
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
    partnerRouteKey,
} from '@/lib/partner/native-route';
import { assertPartnerPriceChangeSafe } from './pricing-request-guard';

type SpecialUsable = Record<string, Record<string, string>>;

interface PartnerOptionsPlan {
    ratios: NestedRatioMap;
    special: SpecialUsable;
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
    /** 写之前的原文，用于恢复。 */
    raw: Record<string, string>;
}

function optionText(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    return typeof value === 'string' ? value : JSON.stringify(value);
}

async function readLiveOptions(): Promise<LiveOptions> {
    const options = await getSaleRuleOptions();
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

/** 恢复已尝试写过的配置项（失败的写也可能已提交，所以一并恢复）。 */
async function restoreOptions(live: LiveOptions, keys: string[], operation: string): Promise<void> {
    for (const key of [...keys].reverse()) {
        try {
            await assertOptionSyncWritable();
            await putOption(key, live.raw[key], 30_000);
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
    const attempted: string[] = [];
    const restore = () => restoreOptions(live, attempted, operation);
    if (!writes.length) return restore;
    try {
        for (const write of writes) {
            // 先记下再发请求：超时的写可能已经在 new-api 生效。
            attempted.push(write.key);
            await putJsonOptionWithReadback({
                key: write.key,
                value: write.value,
                operation: `${operation}:${write.key}`,
                matches: write.matches,
            });
        }
        const after = await getSaleRuleOptions();
        if (writes.some((write) => !write.matches(after[write.key]))) {
            throw new PartnerPricingError('new-api 未按预期保存代理价格，已恢复原值，请核对后重试。', 502);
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
            !PARTNER_BILLING_GROUP.test(billing_group) ||
            !(live.groupRatio[billing_group] > 0) ||
            Object.hasOwn(live.usableGroups, billing_group)
        )
            continue;
        const userGroup = owner_call ? partnerOwnerUserGroup(tenantId) : partnerUserGroup(tenantId);
        (plan.special[userGroup] ??= {})[`+:${billing_group}`] = billing_group;
    }
}

async function planNativePrices(tenantId: string, live: LiveOptions) {
    const routes = loadProvisionedPartnerRoutes();
    const cells = await loadPartnerNativePriceCells(tenantId);
    const channels = cells.length && routes.size ? await listChannelsForCatalogSync() : [];
    const owner: RatioMap = {};
    const customer: RatioMap = {};
    const ownerGroups = new Set<string>();
    const customerGroups = new Set<string>();
    for (const cell of cells) {
        const route = routes.get(partnerRouteKey(cell.groupKey, cell.model, cell.condition));
        if (
            !route ||
            !partnerNativeRouteMatches({
                ...cell,
                route,
                channels,
                groupRatio: live.groupRatio,
                usableGroups: live.usableGroups,
            })
        )
            continue;
        if (cell.owner !== null && cell.owner > 0) {
            owner[route.billingGroup] = cell.owner;
            ownerGroups.add(cell.sourceGroup);
        }
        if (cell.retail !== null && cell.retail > 0) {
            customer[route.billingGroup] = cell.retail;
            customerGroups.add(cell.sourceGroup);
        }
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
        if (!plannedWrites(live, plan).length && !tenant.partner_price_sync_pending) return false;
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
export async function reconcilePartnerPricing(): Promise<string[]> {
    const live = await readLiveOptions();
    const fromOptions = [...Object.keys(live.ratios), ...Object.keys(live.special)]
        .map(tenantIdFromPartnerGroup)
        .filter((id): id is string => id !== null);
    const [priced, modelPriced, groupPriced, pending] = await Promise.all([
        prisma.partnerGroupPrice.findMany({ distinct: ['tenant_id'], select: { tenant_id: true } }),
        prisma.partnerModelPrice.findMany({ distinct: ['tenant_id'], select: { tenant_id: true } }),
        prisma.partnerModelGroupDefault.findMany({ distinct: ['tenant_id'], select: { tenant_id: true } }),
        prisma.tenant.findMany({ where: { partner_price_sync_pending: true }, select: { id: true } }),
    ]);
    const candidates = [
        ...new Set([
            ...priced.map((row) => row.tenant_id),
            ...modelPriced.map((row) => row.tenant_id),
            ...groupPriced.map((row) => row.tenant_id),
            ...fromOptions,
            ...pending.map((row) => row.id),
        ]),
    ];
    if (!candidates.length) return [];
    const tenants = await prisma.tenant.findMany({
        where: { id: { in: candidates.filter((id) => id !== PLATFORM_TENANT_ID) } },
        select: { id: true },
    });
    const rewritten: string[] = [];
    for (const { id } of tenants) {
        try {
            if (await resyncPartnerPricing(id)) rewritten.push(id);
        } catch (err) {
            console.error('[partner-pricing] 代理配置对账失败', {
                tenantId: id,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
    return rewritten;
}

/** 该代理已开放（有零售率）的 new-api 计费分组。 */
export async function openPartnerGroups(tenantId: string): Promise<Set<string>> {
    const [quotes, billingGroups] = await Promise.all([loadPartnerModelQuotes(tenantId), loadPlatformBillingGroups()]);
    return new Set([...billingGroups].filter(([tier]) => quotes.openTiers.has(tier)).map(([, group]) => group));
}
