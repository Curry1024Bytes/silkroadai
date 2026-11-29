import 'server-only';

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { assertPricingCatalogWritable, PricingPublishError } from '@/lib/admin/pricing-publish-lock';
import { managedSaleGroups } from '@/lib/pricing-rules/guards';
import { assertLegacyCustomerPricingWritable } from '@/lib/customer-pricing/guards';
import { isPartnerTenant } from '@/lib/partner/group';
import {
    getOption,
    getTokenForCustomer,
    getUser,
    listTokensForCustomer,
    putOption,
    updateTokenForCustomer,
    updateUser,
    type NewApiToken,
    type NewApiUser,
} from '@/lib/newapi/client';

export const GROUP_GROUP_RATIO_OPTION = 'GroupGroupRatio';
const PORTAL_PERSISTENCE_FAILURE =
    'Portal persistence failed; new-api compensation was attempted. Check high-priority logs.';

// GroupGroupRatio is one global JSON option. Serialize Portal-originated
// read/merge/write flows in this process so concurrent admin saves do not
// lose each other's rules. new-api has no CAS/ETag for this option; native
// admin edits remain an operational conflict and are post-write verified.
let optionSyncTail: Promise<void> = Promise.resolve();
let keyMigrationTail: Promise<void> = Promise.resolve();
const optionWriteContext = new AsyncLocalStorage<{ tx: Prisma.TransactionClient; writeDeadline: number }>();

export async function assertOptionSyncWritable() {
    const context = optionWriteContext.getStore();
    if (!context) throw new UserTierMultiplierError('Missing pricing coordination context', 409);
    // Recheck the transaction immediately before every remote write, including
    // compensation. An expired transaction must never continue writing options.
    await assertPricingCatalogWritable(context.tx);
    if (Date.now() > context.writeDeadline)
        throw new UserTierMultiplierError('客户倍率操作已超过安全写入时限，请核对当前状态。', 409);
}

export async function withOptionSyncLock<T>(work: () => Promise<T>, coordinatePricing = true): Promise<T> {
    const previous = optionSyncTail;
    let release: () => void = () => undefined;
    optionSyncTail = new Promise<void>((resolve) => {
        release = resolve;
    });
    await previous;
    try {
        // All customer group changes participate in the shared database mutex.
        if (!coordinatePricing) return await work();
        // Hold the same database mutex as global price publications for this
        // entire read/merge/write/verification flow, across Portal processes.
        return await prisma.$transaction(
            async (tx) => {
                await assertPricingCatalogWritable(tx);
                return optionWriteContext.run({ tx, writeDeadline: Date.now() + 90_000 }, work);
            },
            { timeout: 120_000, maxWait: 5_000 },
        );
    } catch (error) {
        if (error instanceof PricingPublishError) throw new UserTierMultiplierError(error.message, error.status);
        if (error && typeof error === 'object' && 'code' in error && ['P2028', 'P2034'].includes(String(error.code))) {
            throw new UserTierMultiplierError('定价或客户倍率正在修改，请稍后核对再重试。', 409);
        }
        throw error;
    } finally {
        release();
    }
}

async function withKeyMigrationLock<T>(work: () => Promise<T>): Promise<T> {
    const previous = keyMigrationTail;
    let release: () => void = () => undefined;
    keyMigrationTail = new Promise<void>((resolve) => {
        release = resolve;
    });
    await previous;
    try {
        return await work();
    } finally {
        release();
    }
}

type GroupGroupRatio = Record<string, Record<string, number>>;

export class UserTierMultiplierError extends Error {
    constructor(
        message: string,
        public readonly status: number = 502,
    ) {
        super(message);
        this.name = 'UserTierMultiplierError';
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Keep this strict: a malformed upstream option must never be silently
 * replaced by a smaller document when an operator saves one customer rule.
 */
export function parseGroupGroupRatio(raw: string | null): GroupGroupRatio {
    if (raw == null || raw.trim() === '') return {};

    let decoded: unknown;
    try {
        decoded = JSON.parse(raw);
    } catch {
        throw new UserTierMultiplierError(`${GROUP_GROUP_RATIO_OPTION} is not valid JSON; refusing to overwrite it`);
    }
    if (!isRecord(decoded)) {
        throw new UserTierMultiplierError(
            `${GROUP_GROUP_RATIO_OPTION} must be a JSON object; refusing to overwrite it`,
        );
    }

    const result: GroupGroupRatio = {};
    for (const [userGroup, rules] of Object.entries(decoded)) {
        if (!userGroup.trim() || !isRecord(rules)) {
            throw new UserTierMultiplierError(`${GROUP_GROUP_RATIO_OPTION} has an invalid user-group rule`);
        }
        const inner: Record<string, number> = {};
        for (const [billingGroup, ratio] of Object.entries(rules)) {
            if (!billingGroup.trim() || typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0) {
                throw new UserTierMultiplierError(`${GROUP_GROUP_RATIO_OPTION} has an invalid multiplier`);
            }
            inner[billingGroup] = ratio;
        }
        result[userGroup] = inner;
    }
    return result;
}

function cloneGroupGroupRatio(value: GroupGroupRatio): GroupGroupRatio {
    return Object.fromEntries(Object.entries(value).map(([group, rules]) => [group, { ...rules }]));
}

function ratioOptionJson(value: GroupGroupRatio): string {
    return JSON.stringify(value);
}

function equalGroupGroupRatios(left: GroupGroupRatio, right: GroupGroupRatio): boolean {
    const leftGroups = Object.keys(left);
    const rightGroups = Object.keys(right);
    if (leftGroups.length !== rightGroups.length) return false;

    return leftGroups.every((userGroup) => {
        const leftRules = left[userGroup];
        const rightRules = right[userGroup];
        if (!rightRules) return false;
        const leftBillingGroups = Object.keys(leftRules);
        if (leftBillingGroups.length !== Object.keys(rightRules).length) return false;
        return leftBillingGroups.every((billingGroup) => leftRules[billingGroup] === rightRules[billingGroup]);
    });
}

export function internalNewApiUserGroup(portalUserId: string): string {
    // Full UUID removes the collision risk of a short prefix while staying
    // well below new-api User.group's 64-character storage limit.
    return `portal-user-${portalUserId.replaceAll('-', '')}`;
}

function assertSafeInternalGroup(group: string, usableGroupsRaw: string | null, ratiosRaw: string | null): void {
    const usableGroups = parseStringMap(usableGroupsRaw, 'UserUsableGroups');
    if (Object.hasOwn(usableGroups, group)) {
        throw new UserTierMultiplierError(
            `Reserved internal group ${group} is present in UserUsableGroups; remove it from new-api before saving`,
            409,
        );
    }

    const ratios = parseFlatRatioMap(ratiosRaw);
    if (Object.hasOwn(ratios, group)) {
        throw new UserTierMultiplierError(
            `Reserved internal group ${group} is present in GroupRatio; remove it from new-api before saving`,
            409,
        );
    }
}

function parseStringMap(raw: string | null, optionName: string): Record<string, string> {
    if (raw == null || raw.trim() === '') return {};
    let decoded: unknown;
    try {
        decoded = JSON.parse(raw);
    } catch {
        throw new UserTierMultiplierError(`${optionName} is not valid JSON; cannot verify internal group visibility`);
    }
    if (!isRecord(decoded) || Object.values(decoded).some((value) => typeof value !== 'string')) {
        throw new UserTierMultiplierError(`${optionName} is malformed; cannot verify internal group visibility`);
    }
    return decoded as Record<string, string>;
}

function parseFlatRatioMap(raw: string | null): Record<string, number> {
    if (raw == null || raw.trim() === '') return {};
    let decoded: unknown;
    try {
        decoded = JSON.parse(raw);
    } catch {
        throw new UserTierMultiplierError('GroupRatio is not valid JSON; cannot verify internal group visibility');
    }
    if (
        !isRecord(decoded) ||
        Object.values(decoded).some((value) => typeof value !== 'number' || !Number.isFinite(value))
    ) {
        throw new UserTierMultiplierError('GroupRatio is malformed; cannot verify internal group visibility');
    }
    return decoded as Record<string, number>;
}

/**
 * A timeout can mean either "new-api rejected the write" or "new-api committed
 * it but the response was lost". Read back the exact state before deciding
 * whether Portal may continue or compensate.
 */
export async function updateUserGroupWithReadback(args: {
    user: NewApiUser;
    group: string;
    operation: string;
    force?: boolean;
}): Promise<boolean> {
    if (!args.force && args.user.group === args.group) return false;

    await assertOptionSyncWritable();
    try {
        await updateUser({ ...args.user, group: args.group }, 30_000);
        return true;
    } catch (writeErr) {
        try {
            const reloaded = await getUser(args.user.id);
            if (reloaded.group === args.group) return true;
        } catch (readErr) {
            console.error('[user-tier-multiplier] CRITICAL cannot reconcile uncertain new-api user write', {
                operation: args.operation,
                userId: args.user.id,
                writeError: writeErr instanceof Error ? writeErr.message : String(writeErr),
                readError: readErr instanceof Error ? readErr.message : String(readErr),
            });
        }
        throw writeErr;
    }
}

export async function putGroupGroupRatioWithReadback(args: { value: string; operation: string }): Promise<boolean> {
    const expected = parseGroupGroupRatio(args.value);
    await assertOptionSyncWritable();
    try {
        await putOption(GROUP_GROUP_RATIO_OPTION, args.value, 30_000);
        return true;
    } catch (writeErr) {
        try {
            const actual = parseGroupGroupRatio(await getOption(GROUP_GROUP_RATIO_OPTION));
            if (equalGroupGroupRatios(actual, expected)) return true;
        } catch (readErr) {
            console.error('[user-tier-multiplier] CRITICAL cannot reconcile uncertain new-api option write', {
                operation: args.operation,
                option: GROUP_GROUP_RATIO_OPTION,
                writeError: writeErr instanceof Error ? writeErr.message : String(writeErr),
                readError: readErr instanceof Error ? readErr.message : String(readErr),
            });
        }
        throw writeErr;
    }
}

/**
 * Write one JSON option and confirm the committed value. A lost response is
 * reconciled by reading back; an unreadable result stays a failure so the
 * caller can restore the previous value.
 */
export async function putJsonOptionWithReadback(args: {
    key: string;
    value: string;
    operation: string;
    matches: (raw: string | null) => boolean;
}): Promise<void> {
    await assertOptionSyncWritable();
    try {
        await putOption(args.key, args.value, 30_000);
    } catch (writeErr) {
        try {
            if (args.matches(await getOption(args.key))) return;
        } catch (readErr) {
            console.error('[user-tier-multiplier] CRITICAL cannot reconcile uncertain new-api option write', {
                operation: args.operation,
                option: args.key,
                writeError: writeErr instanceof Error ? writeErr.message : String(writeErr),
                readError: readErr instanceof Error ? readErr.message : String(readErr),
            });
        }
        throw writeErr;
    }
}

async function rollbackNewApiState(args: {
    user: NewApiUser;
    originalRatioJson: string;
    changedUser: boolean;
    changedRatio: boolean;
    operation: string;
}): Promise<void> {
    const failures: unknown[] = [];
    if (args.changedRatio) {
        try {
            await putGroupGroupRatioWithReadback({
                value: args.originalRatioJson,
                operation: `${args.operation}-restore-option`,
            });
        } catch (err) {
            failures.push(err);
        }
    }
    if (args.changedUser) {
        try {
            await updateUserGroupWithReadback({
                user: args.user,
                group: args.user.group,
                operation: `${args.operation}-restore-user`,
                force: true,
            });
        } catch (err) {
            failures.push(err);
        }
    }
    if (failures.length > 0) {
        console.error('[user-tier-multiplier] CRITICAL new-api rollback failed', {
            operation: args.operation,
            userId: args.user.id,
            failures: failures.map((failure) => (failure instanceof Error ? failure.message : String(failure))),
        });
    }
}

async function verifyNewApiState(args: {
    userId: number;
    userGroup: string;
    expectedRatio: number | undefined;
    billingGroup: string;
}) {
    const [reloadedUser, ratioRaw] = await Promise.all([getUser(args.userId), getOption(GROUP_GROUP_RATIO_OPTION)]);
    const ratios = parseGroupGroupRatio(ratioRaw);
    const actual = ratios[args.userGroup]?.[args.billingGroup];
    if (reloadedUser.group !== args.userGroup || actual !== args.expectedRatio) {
        throw new UserTierMultiplierError('new-api did not persist the requested dedicated multiplier');
    }
}

export async function listUserTierMultipliers(userId: string) {
    return prisma.userTierMultiplier.findMany({
        where: { user_id: userId, enabled: true },
        orderBy: { created_at: 'asc' },
        select: {
            id: true,
            tier_key: true,
            newapi_billing_group: true,
            multiplier: true,
            managed_by_rules: true,
            synced_at: true,
            created_at: true,
            updated_at: true,
        },
    });
}

async function saveUserTierMultiplierUnlocked(args: {
    user: { id: string; tenant_id: string | null; newapi_user_id: number | null };
    tierKey: string;
    multiplier: number;
    createdBy: string | null;
}) {
    try {
        await assertLegacyCustomerPricingWritable(args.user.id);
    } catch (error) {
        throw new UserTierMultiplierError(
            error instanceof Error ? error.message : '客户官方基准定价正在管理该账户。',
            409,
        );
    }
    // 代理客户在 partner-X 用户分组里按代理零售率扣费，移进 portal-user-* 会脱离代理定价。
    if (isPartnerTenant(args.user.tenant_id)) {
        throw new UserTierMultiplierError('代理客户的价格由代理设定，不能设置平台专属倍率。', 409);
    }
    if (args.user.newapi_user_id == null) {
        throw new UserTierMultiplierError('Customer has no linked new-api account', 409);
    }
    if (!Number.isFinite(args.multiplier) || args.multiplier <= 0 || args.multiplier > 100) {
        throw new UserTierMultiplierError('Multiplier must be a positive number no greater than 100', 400);
    }

    const tier = await prisma.channelGroup.findFirst({
        where: { tenant_id: args.user.tenant_id ?? PLATFORM_TENANT_ID, key: args.tierKey, enabled: true },
        select: { key: true, newapi_group: true, display_name: true },
    });
    if (!tier) throw new UserTierMultiplierError('Selected Portal tier is unavailable', 400);
    if ((await managedSaleGroups(prisma, [tier.newapi_group])).size)
        throw new UserTierMultiplierError('该档次已由售卖规则管理，请在客户页的「售卖折扣」中设置该客户的折扣。', 409);

    const [existing, conflictingGroupRule, priorActiveOverride] = await Promise.all([
        prisma.userTierMultiplier.findUnique({
            where: { user_id_tier_key: { user_id: args.user.id, tier_key: tier.key } },
            select: { id: true, newapi_user_group: true, original_newapi_user_group: true },
        }),
        prisma.userTierMultiplier.findFirst({
            where: {
                user_id: args.user.id,
                enabled: true,
                newapi_billing_group: tier.newapi_group,
                NOT: { tier_key: tier.key },
            },
            select: { tier_key: true },
        }),
        prisma.userTierMultiplier.findFirst({
            where: { user_id: args.user.id, enabled: true },
            select: { original_newapi_user_group: true },
        }),
    ]);
    if (conflictingGroupRule) {
        throw new UserTierMultiplierError(
            `Portal tier ${conflictingGroupRule.tier_key} already owns this new-api billing group for the customer`,
            409,
        );
    }
    const internalGroup = existing?.newapi_user_group ?? internalNewApiUserGroup(args.user.id);

    const [newApiUser, originalRatioRaw, usableGroupsRaw, publicRatiosRaw] = await Promise.all([
        getUser(args.user.newapi_user_id),
        getOption(GROUP_GROUP_RATIO_OPTION),
        getOption('UserUsableGroups'),
        getOption('GroupRatio'),
    ]);
    assertSafeInternalGroup(internalGroup, usableGroupsRaw, publicRatiosRaw);
    const publicRatios = parseFlatRatioMap(publicRatiosRaw);
    if (!Object.hasOwn(publicRatios, tier.newapi_group)) {
        throw new UserTierMultiplierError(
            `new-api GroupRatio does not contain the selected billing group ${tier.newapi_group}`,
            409,
        );
    }
    const originalRatios = parseGroupGroupRatio(originalRatioRaw);
    const nextRatios = cloneGroupGroupRatio(originalRatios);
    nextRatios[internalGroup] = { ...nextRatios[internalGroup], [tier.newapi_group]: args.multiplier };
    const nextRatioJson = ratioOptionJson(nextRatios);
    const originalRatioJson = originalRatioRaw ?? '{}';
    // Multiple Portal tiers can map to different new-api billing groups for
    // the same customer. They all share the one User.group, so every row must
    // retain the very first pre-override group for last-rule restoration.
    const originalUserGroup =
        existing?.original_newapi_user_group ?? priorActiveOverride?.original_newapi_user_group ?? newApiUser.group;

    let changedUser = false;
    let changedRatio = false;
    try {
        if (newApiUser.group !== internalGroup) {
            // Mark before the network call: a failed response is ambiguous,
            // so compensation must assume new-api may have committed it.
            changedUser = true;
            await updateUserGroupWithReadback({
                user: newApiUser,
                group: internalGroup,
                operation: 'save-set-user-group',
            });
        }
        changedRatio = true;
        await putGroupGroupRatioWithReadback({
            value: nextRatioJson,
            operation: 'save-set-option',
        });
        await verifyNewApiState({
            userId: args.user.newapi_user_id,
            userGroup: internalGroup,
            billingGroup: tier.newapi_group,
            expectedRatio: args.multiplier,
        });

        try {
            const now = new Date();
            return await prisma.userTierMultiplier.upsert({
                where: { user_id_tier_key: { user_id: args.user.id, tier_key: tier.key } },
                create: {
                    user_id: args.user.id,
                    tier_key: tier.key,
                    newapi_billing_group: tier.newapi_group,
                    newapi_user_group: internalGroup,
                    original_newapi_user_group: originalUserGroup,
                    multiplier: args.multiplier,
                    enabled: true,
                    synced_at: now,
                    created_by: args.createdBy,
                },
                update: {
                    newapi_billing_group: tier.newapi_group,
                    newapi_user_group: internalGroup,
                    original_newapi_user_group: originalUserGroup,
                    multiplier: args.multiplier,
                    enabled: true,
                    synced_at: now,
                    created_by: args.createdBy,
                },
                select: {
                    id: true,
                    tier_key: true,
                    newapi_billing_group: true,
                    multiplier: true,
                    synced_at: true,
                    created_at: true,
                    updated_at: true,
                },
            });
        } catch {
            await rollbackNewApiState({
                user: newApiUser,
                originalRatioJson,
                changedUser,
                changedRatio,
                operation: 'persist-save',
            });
            throw new UserTierMultiplierError(PORTAL_PERSISTENCE_FAILURE);
        }
    } catch (err) {
        if (!(err instanceof UserTierMultiplierError && err.message === PORTAL_PERSISTENCE_FAILURE)) {
            await rollbackNewApiState({
                user: newApiUser,
                originalRatioJson,
                changedUser,
                changedRatio,
                operation: 'save',
            });
        }
        throw err;
    }
}

async function disableUserTierMultiplierUnlocked(args: {
    user: { id: string; newapi_user_id: number | null };
    overrideId: string;
}) {
    try {
        await assertLegacyCustomerPricingWritable(args.user.id);
    } catch (error) {
        throw new UserTierMultiplierError(error instanceof Error ? error.message : '请使用官方基准定价面板。', 409);
    }
    if (args.user.newapi_user_id == null) {
        throw new UserTierMultiplierError('Customer has no linked new-api account', 409);
    }

    const override = await prisma.userTierMultiplier.findFirst({
        where: { id: args.overrideId, user_id: args.user.id, enabled: true },
        select: {
            id: true,
            tier_key: true,
            newapi_billing_group: true,
            newapi_user_group: true,
            original_newapi_user_group: true,
            managed_by_rules: true,
        },
    });
    if (!override) throw new UserTierMultiplierError('Dedicated multiplier not found', 404);
    if (override.managed_by_rules)
        throw new UserTierMultiplierError('该倍率由售卖规则生成，请在客户页的「售卖折扣」中修改或删除对应规则。', 409);

    const [newApiUser, originalRatioRaw, activeRules] = await Promise.all([
        getUser(args.user.newapi_user_id),
        getOption(GROUP_GROUP_RATIO_OPTION),
        prisma.userTierMultiplier.findMany({
            where: { user_id: args.user.id, enabled: true, NOT: { id: override.id } },
            select: { id: true },
        }),
    ]);
    if (newApiUser.group !== override.newapi_user_group) {
        throw new UserTierMultiplierError(
            'new-api user group changed outside Portal; refusing to remove a rule unsafely',
            409,
        );
    }

    const originalRatios = parseGroupGroupRatio(originalRatioRaw);
    const nextRatios = cloneGroupGroupRatio(originalRatios);
    const perUser = nextRatios[override.newapi_user_group];
    if (perUser) {
        delete perUser[override.newapi_billing_group];
        if (Object.keys(perUser).length === 0) delete nextRatios[override.newapi_user_group];
    }
    const nextRatioJson = ratioOptionJson(nextRatios);
    const originalRatioJson = originalRatioRaw ?? '{}';
    const isLastRule = activeRules.length === 0;
    const restoredGroup = isLastRule ? override.original_newapi_user_group : override.newapi_user_group;

    let changedUser = false;
    let changedRatio = false;
    try {
        if (isLastRule) {
            changedUser = newApiUser.group !== restoredGroup;
            await updateUserGroupWithReadback({
                user: newApiUser,
                group: restoredGroup,
                operation: 'delete-restore-user-group',
            });
        }
        changedRatio = true;
        await putGroupGroupRatioWithReadback({
            value: nextRatioJson,
            operation: 'delete-remove-option',
        });
        await verifyNewApiState({
            userId: args.user.newapi_user_id,
            userGroup: restoredGroup,
            billingGroup: override.newapi_billing_group,
            expectedRatio: nextRatios[restoredGroup]?.[override.newapi_billing_group],
        });

        try {
            return await prisma.userTierMultiplier.update({
                where: { id: override.id },
                data: { enabled: false, synced_at: new Date() },
                select: { id: true },
            });
        } catch {
            await rollbackNewApiState({
                user: newApiUser,
                originalRatioJson,
                changedUser,
                changedRatio,
                operation: 'persist-delete',
            });
            throw new UserTierMultiplierError(PORTAL_PERSISTENCE_FAILURE);
        }
    } catch (err) {
        if (!(err instanceof UserTierMultiplierError && err.message === PORTAL_PERSISTENCE_FAILURE)) {
            await rollbackNewApiState({
                user: newApiUser,
                originalRatioJson,
                changedUser,
                changedRatio,
                operation: 'delete',
            });
        }
        throw err;
    }
}

/** Serialize all Portal updates to new-api's global GroupGroupRatio option. */
export function saveUserTierMultiplier(args: Parameters<typeof saveUserTierMultiplierUnlocked>[0]) {
    return withOptionSyncLock(() => saveUserTierMultiplierUnlocked(args));
}

/** Serialize deletes with saves so global-option updates cannot interleave. */
export function disableUserTierMultiplier(args: Parameters<typeof disableUserTierMultiplierUnlocked>[0]) {
    return withOptionSyncLock(() => disableUserTierMultiplierUnlocked(args));
}

type KeyMigrationUser = {
    id: string;
    tenant_id: string | null;
    newapi_user_id: number | null;
    newapi_access_token: string | null;
};

type TokenSnapshot = {
    portalId: string;
    upstream: NewApiToken;
};

export async function listAllCustomerTokens(customerAuth: {
    accessToken: string;
    userId: number;
}): Promise<NewApiToken[]> {
    const pageSize = 100;
    const result: NewApiToken[] = [];
    const seen = new Set<number>();
    for (let page = 1; page <= 10_000; page += 1) {
        const response = await listTokensForCustomer(customerAuth, page, pageSize);
        for (const token of response.items) {
            if (!seen.has(token.id)) {
                seen.add(token.id);
                result.push(token);
            }
        }
        if (result.length >= response.total || response.items.length === 0) return result;
    }
    throw new UserTierMultiplierError('new-api returned too many token pages; refusing partial migration', 502);
}

type TokenMigrationPhase = 'forward' | 'compensate';
class TokenMigrationIncompleteError extends UserTierMultiplierError {
    constructor(prefix = 'Token migration failed') {
        super(
            `${prefix}; token migration needs manual reconciliation. Some remote groups may differ from Portal; verify the keys before retrying.`,
            502,
        );
    }
}

/** Forward work ends at 60s, reserving the final 30s for compensation. */
async function tokenMigrationTimeout(phase: TokenMigrationPhase): Promise<number> {
    const context = optionWriteContext.getStore();
    if (!context) throw new UserTierMultiplierError('Missing pricing coordination context', 409);
    await assertPricingCatalogWritable(context.tx);
    const deadline = context.writeDeadline - (phase === 'forward' ? 30_000 : 0);
    const remaining = deadline - Date.now();
    if (remaining <= 0)
        throw new UserTierMultiplierError(
            'Token migration exceeded its safe processing time; verify the current groups before retrying.',
            409,
        );
    return Math.min(10_000, remaining);
}

async function updateTokenGroupWithReadback(args: {
    customerAuth: { accessToken: string; userId: number };
    token: NewApiToken;
    group: string;
    operation: string;
    phase: TokenMigrationPhase;
    beforeWrite?: () => void;
}): Promise<void> {
    const next = { ...args.token, group: args.group };
    // A failed guard never becomes an uncertain PUT and never triggers readback acceptance.
    const timeout = await tokenMigrationTimeout(args.phase);
    args.beforeWrite?.();
    try {
        await updateTokenForCustomer(args.customerAuth, next, timeout);
    } catch (writeErr) {
        try {
            const actual = await getTokenForCustomer(
                args.customerAuth,
                args.token.id,
                await tokenMigrationTimeout(args.phase),
            );
            if (actual.group === args.group) return;
        } catch (readErr) {
            console.error('[user-tier-multiplier] CRITICAL cannot reconcile uncertain new-api token write', {
                operation: args.operation,
                tokenId: args.token.id,
                writeError: writeErr instanceof Error ? writeErr.message : String(writeErr),
                readError: readErr instanceof Error ? readErr.message : String(readErr),
            });
        }
        throw writeErr;
    }

    const actual = await getTokenForCustomer(args.customerAuth, args.token.id, await tokenMigrationTimeout(args.phase));
    if (actual.group !== args.group) {
        throw new UserTierMultiplierError(
            `new-api token ${args.token.id} did not persist billing group ${args.group}`,
            502,
        );
    }
}

async function compensateTokenGroups(args: {
    customerAuth: { accessToken: string; userId: number };
    snapshots: TokenSnapshot[];
    operation: string;
}): Promise<boolean> {
    const failures: Array<{ tokenId: number; err: unknown }> = [];
    for (const snapshot of args.snapshots) {
        try {
            await updateTokenGroupWithReadback({
                customerAuth: args.customerAuth,
                token: snapshot.upstream,
                group: snapshot.upstream.group,
                operation: `${args.operation}-restore-${snapshot.upstream.id}`,
                phase: 'compensate',
            });
        } catch (err) {
            failures.push({ tokenId: snapshot.upstream.id, err });
        }
    }
    if (failures.length > 0) {
        console.error('[user-tier-multiplier] CRITICAL token migration rollback failed', {
            operation: args.operation,
            failures: failures.map(({ tokenId, err }) => ({
                tokenId,
                error: err instanceof Error ? err.message : String(err),
            })),
        });
    }
    return failures.length === 0;
}

async function migrateUserKeysToTierUnlocked(
    args: { user: KeyMigrationUser; tierKey: string },
    observer: { remoteAttempted(): void; compensationVerified(): void },
) {
    try {
        await assertLegacyCustomerPricingWritable(args.user.id);
    } catch (error) {
        throw new UserTierMultiplierError(error instanceof Error ? error.message : '请使用官方基准定价面板。', 409);
    }
    if (args.user.newapi_user_id == null || !args.user.newapi_access_token) {
        throw new UserTierMultiplierError('Customer has no linked new-api account', 409);
    }

    const tier = await prisma.channelGroup.findFirst({
        where: { tenant_id: args.user.tenant_id ?? PLATFORM_TENANT_ID, key: args.tierKey, enabled: true },
        select: { key: true, newapi_group: true, display_name: true },
    });
    if (!tier) throw new UserTierMultiplierError('Selected Portal tier is unavailable', 400);

    const override = await prisma.userTierMultiplier.findFirst({
        where: {
            user_id: args.user.id,
            tier_key: tier.key,
            newapi_billing_group: tier.newapi_group,
            enabled: true,
        },
        select: { id: true, multiplier: true, newapi_user_group: true },
    });
    if (!override) {
        throw new UserTierMultiplierError('Selected tier has no active dedicated multiplier', 409);
    }

    const portalKeys = await prisma.newApiToken.findMany({
        where: { user_id: args.user.id, status: 'active' },
        select: { id: true, newapi_token_id: true, tier: true },
        orderBy: { created_at: 'asc' },
    });
    const customerAuth = { accessToken: args.user.newapi_access_token, userId: args.user.newapi_user_id };
    if (portalKeys.length === 0) {
        return {
            tier_key: tier.key,
            tier_display_name: tier.display_name,
            migrated_count: 0,
            already_target_count: 0,
            total_active_keys: 0,
        };
    }

    const [newApiUser, upstreamTokens, groupGroupRatioRaw] = await Promise.all([
        getUser(args.user.newapi_user_id),
        listAllCustomerTokens(customerAuth),
        getOption(GROUP_GROUP_RATIO_OPTION),
    ]);
    if (newApiUser.group !== override.newapi_user_group) {
        throw new UserTierMultiplierError('new-api user group does not match the active dedicated multiplier', 409);
    }
    const currentRatios = parseGroupGroupRatio(groupGroupRatioRaw);
    if (currentRatios[override.newapi_user_group]?.[tier.newapi_group] !== Number(override.multiplier)) {
        throw new UserTierMultiplierError(
            'new-api dedicated multiplier is out of sync; save it again before migrating keys',
            409,
        );
    }
    const upstreamById = new Map(upstreamTokens.map((token) => [token.id, token]));
    const snapshots: TokenSnapshot[] = [];
    for (const portalKey of portalKeys) {
        const token = upstreamById.get(portalKey.newapi_token_id);
        if (!token || token.status !== 1 || token.user_id !== args.user.newapi_user_id) {
            throw new UserTierMultiplierError(
                `Active Portal key ${portalKey.id} is missing or inactive in new-api; no keys were changed`,
                409,
            );
        }
        snapshots.push({ portalId: portalKey.id, upstream: token });
    }

    const toMigrate = snapshots.filter(({ upstream }) => upstream.group !== tier.newapi_group);
    const alreadyTargetCount = snapshots.length - toMigrate.length;
    const attempted: TokenSnapshot[] = [];
    let failureStage: 'migrate' | 'persist' = 'migrate';
    try {
        for (const snapshot of toMigrate) {
            await updateTokenGroupWithReadback({
                customerAuth,
                token: snapshot.upstream,
                group: tier.newapi_group,
                operation: `migrate-${snapshot.upstream.id}`,
                phase: 'forward',
                beforeWrite: () => {
                    attempted.push(snapshot);
                    observer.remoteAttempted();
                },
            });
        }

        const verified = await Promise.all(
            snapshots.map(async (snapshot) => {
                const current = await getTokenForCustomer(
                    customerAuth,
                    snapshot.upstream.id,
                    await tokenMigrationTimeout('forward'),
                );
                return current.group === tier.newapi_group;
            }),
        );
        if (verified.some((value) => !value)) throw new UserTierMultiplierError('Token group verification failed', 502);

        failureStage = 'persist';
        await tokenMigrationTimeout('forward');
        // Persist inside the transaction holding the mutex. A nested independent
        // commit could otherwise survive loss of the outer coordination transaction.
        const context = optionWriteContext.getStore()!;
        await context.tx.$executeRaw`SAVEPOINT token_migration_persist`;
        let updated: { count: number };
        try {
            updated = await context.tx.newApiToken.updateMany({
                where: { id: { in: snapshots.map(({ portalId }) => portalId) }, status: 'active' },
                data: { tier: tier.key },
            });
            if (updated.count !== snapshots.length)
                throw new UserTierMultiplierError('Some active Portal keys changed while migration was running', 409);
            await context.tx.$executeRaw`RELEASE SAVEPOINT token_migration_persist`;
        } catch (error) {
            // A real SQL error aborts a PostgreSQL transaction. Restore it before
            // guard-protected compensation; transaction loss still fails closed.
            await context.tx.$executeRaw`ROLLBACK TO SAVEPOINT token_migration_persist`.catch(() => undefined);
            throw error;
        }
        return {
            tier_key: tier.key,
            tier_display_name: tier.display_name,
            migrated_count: toMigrate.length,
            already_target_count: alreadyTargetCount,
            total_active_keys: updated.count,
        };
    } catch (error) {
        // Exactly one compensation pass. A failed/expired guard or failed readback
        // is not a rollback: keep that distinction visible to the operator.
        const restored = await compensateTokenGroups({ customerAuth, snapshots: attempted, operation: failureStage });
        if (!restored)
            throw new TokenMigrationIncompleteError(
                failureStage === 'persist' ? 'Portal persistence failed' : 'Token migration failed',
            );
        observer.compensationVerified();
        if (failureStage === 'persist')
            throw new UserTierMultiplierError(
                'Portal persistence failed; the prior remote groups were verified after compensation.',
                502,
            );
        throw error;
    }
}

/** Move existing active customer keys to a tier with an active dedicated multiplier. */
export async function migrateUserKeysToTier(args: Parameters<typeof migrateUserKeysToTierUnlocked>[0]) {
    let remoteAttempted = false;
    let compensationVerified = false;
    try {
        // Coordinate with rule saves, retirement and creation throughout the entire lifecycle.
        return await withOptionSyncLock(() =>
            withKeyMigrationLock(() =>
                migrateUserKeysToTierUnlocked(args, {
                    remoteAttempted: () => {
                        remoteAttempted = true;
                    },
                    compensationVerified: () => {
                        compensationVerified = true;
                    },
                }),
            ),
        );
    } catch (error) {
        if (error instanceof TokenMigrationIncompleteError) throw error;
        // This also covers outer transaction expiry/commit failure after the
        // callback returned, where there is no live mutex for safe compensation.
        if (remoteAttempted && !compensationVerified) throw new TokenMigrationIncompleteError();
        throw error;
    }
}
