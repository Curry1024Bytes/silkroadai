import 'server-only';
import type { ModelQualityRoundKey } from '@prisma/client';
import { nativeTokenBindingMatches } from '@/lib/customer-pricing/token-binding';
import { prisma } from '@/lib/db';
import {
    createTokenForCustomer,
    deleteTokenForCustomerStrict,
    getTokenForCustomer,
    getTokenKey,
    getProbeTokenKeys,
    revokeProbeBatch,
    getTokenRevocationCustomerIdentity,
    listTokensForCustomer,
    NewApiTokenSchema,
    type NewApiToken,
} from '@/lib/newapi/client';
import { formatTokenForDisplay } from '@/lib/newapi/token-format';
import { inspectStoredCustomerToken } from '@/lib/newapi/token-revocation';
import { findQualityMonitorAccount, loadQualityMonitorAccount } from './targets';

const PAGE_SIZE = 100;
const MAX_PAGES = 25;
const TOKEN_TIMEOUT_MS = 5_000;
const MAX_LIFETIME_MS = 2 * 60 * 60 * 1000;

type Lease = ModelQualityRoundKey;
type Auth = NonNullable<Awaited<ReturnType<typeof loadQualityMonitorAccount>>>['auth'];

function positiveId(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isExactScope(value: string): boolean {
    return Boolean(value) && value.trim() === value && !/[,\r\n]/.test(value);
}

function isRoundLease(lease: Lease): boolean {
    const life = lease.expires_at.getTime() - lease.created_at.getTime();
    return (
        /^quality-round-[a-f0-9]{32}$/.test(lease.token_name) &&
        lease.token_name === 'quality-round-' + lease.id.replaceAll('-', '') &&
        positiveId(lease.newapi_user_id) &&
        (lease.quota === null || (positiveId(lease.quota) && lease.quota <= 2_147_483_647)) &&
        isExactScope(lease.model_slug) &&
        isExactScope(lease.newapi_group) &&
        lease.newapi_group !== 'auto' &&
        lease.created_at >= lease.scheduled_at &&
        life > 0 &&
        life <= MAX_LIFETIME_MS
    );
}

function expirySeconds(lease: Lease): number {
    return Math.floor(lease.expires_at.getTime() / 1000);
}

function hasRoundScope(token: NewApiToken, lease: Lease, id: number): boolean {
    return (
        positiveId(id) &&
        token.id === id &&
        token.name === lease.token_name &&
        token.user_id === lease.newapi_user_id &&
        token.model_limits_enabled &&
        token.model_limits === lease.model_slug &&
        token.expired_time === expirySeconds(lease) &&
        token.unlimited_quota === (lease.quota === null) &&
        !token.allow_ips?.trim() &&
        nativeTokenBindingMatches(token, { group: lease.newapi_group, auto_groups: null, cross_group_retry: false })
    );
}

async function readRoundToken(auth: Auth, lease: Lease, id: number): Promise<NewApiToken | null> {
    const result = NewApiTokenSchema.safeParse(await getTokenForCustomer(auth, id, TOKEN_TIMEOUT_MS));
    return result.success && hasRoundScope(result.data, lease, id) ? result.data : null;
}

/** Absence is meaningful only after a complete owner-scoped enumeration with stable counts and IDs. */
async function ownerTokens(auth: Auth) {
    const seen = new Set<number>();
    let total: number | undefined;
    const tokens: NewApiToken[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
        const result = await listTokensForCustomer(auth, page, PAGE_SIZE);
        if (
            !result ||
            !Number.isSafeInteger(result.total) ||
            result.total < 0 ||
            (total !== undefined && total !== result.total) ||
            result.total > MAX_PAGES * PAGE_SIZE ||
            !Array.isArray(result.items) ||
            result.items.length !== Math.min(PAGE_SIZE, result.total - seen.size)
        ) {
            throw new Error('Unconfirmed model quality token list');
        }
        total = result.total;
        for (const token of result.items) {
            if (
                !token ||
                !positiveId(token.id) ||
                token.user_id !== auth.userId ||
                typeof token.name !== 'string' ||
                seen.has(token.id)
            ) {
                throw new Error('Unconfirmed model quality token owner');
            }
            seen.add(token.id);
            tokens.push(token);
        }
        if (seen.size === total) return tokens;
    }
    throw new Error('Unconfirmed model quality token list');
}

function uniqueTokenId(tokens: NewApiToken[], name: string) {
    const matches = tokens.filter((token) => token.name === name);
    if (matches.length > 1) throw new Error('Ambiguous model quality token name');
    return matches[0]?.id ?? null;
}
async function findRoundTokenId(auth: Auth, name: string) {
    return uniqueTokenId(await ownerTokens(auth), name);
}

async function recordTokenId(lease: Lease, id: number): Promise<boolean> {
    const result = await prisma.modelQualityRoundKey.updateMany({
        where: {
            id: lease.id,
            quota: lease.quota,
            create_attempted_at: { not: null },
            deleted_at: null,
            last_cleanup_at: lease.last_cleanup_at,
            OR: [{ newapi_token_id: null }, { newapi_token_id: id }],
        },
        data: { newapi_token_id: id },
    });
    return result.count === 1;
}

function mirrorOwner(lease: Lease, id: number) {
    return { newapi_token_id: id, user_id: lease.portal_user_id, key_alias: lease.token_name, tier: lease.group_key };
}

async function storeRefundIdentity(lease: Lease, id: number, secret: string): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
        const current = await tx.modelQualityRoundKey.updateMany({
            where: {
                id: lease.id,
                quota: lease.quota,
                newapi_token_id: id,
                deleted_at: null,
                last_cleanup_at: null,
                expires_at: { gt: new Date() },
            },
            data: { newapi_token_id: id },
        });
        if (current.count !== 1) return false;
        const expected = {
            ...mirrorOwner(lease, id),
            newapi_token_value: secret,
            model_limits_enabled: true,
            model_limits: [lease.model_slug],
            // The refund/relay owner lookups use the raw key, while customer key lists and reveal require active.
            status: 'disabled' as const,
        };
        const row = await tx.newApiToken.upsert({
            where: { newapi_token_id: id },
            create: expected,
            update: {},
            select: { user_id: true, key_alias: true, tier: true, newapi_token_value: true, status: true },
        });
        return (
            row.user_id === expected.user_id &&
            row.key_alias === expected.key_alias &&
            row.tier === expected.tier &&
            row.newapi_token_value === secret &&
            row.status === expected.status
        );
    });
}

async function prepareCredential(candidate: Lease, batch?: { auth: Auth; ownerId: string; before: NewApiToken[] }) {
    try {
        const lease = await prisma.modelQualityRoundKey.findUnique({ where: { id: candidate.id } });
        if (
            !lease ||
            !isRoundLease(lease) ||
            lease.quota !== candidate.quota ||
            lease.deleted_at ||
            lease.last_cleanup_at ||
            lease.scheduled_at.getTime() > Date.now() ||
            expirySeconds(lease) * 1000 <= Date.now()
        ) {
            return null;
        }
        let auth: Auth;
        if (batch) {
            if (
                lease.config_id !== null ||
                lease.portal_user_id !== batch.ownerId ||
                lease.newapi_user_id !== batch.auth.userId ||
                lease.quota === null
            )
                return null;
            auth = batch.auth;
        } else {
            if (!lease.config_id) return null;
            const account = await loadQualityMonitorAccount();
            if (account?.portalUserId !== lease.portal_user_id || account.auth.userId !== lease.newapi_user_id)
                return null;
            auth = account.auth;
            const identity = await getTokenRevocationCustomerIdentity(auth);
            if (identity.id !== lease.newapi_user_id || identity.status !== 1) return null;
        }
        if (!lease.create_attempted_at) {
            if (
                lease.newapi_token_id !== null ||
                (batch
                    ? uniqueTokenId(batch.before, lease.token_name)
                    : await findRoundTokenId(auth, lease.token_name)) !== null
            )
                return null;
            const attempt = await prisma.modelQualityRoundKey.updateMany({
                where: {
                    id: lease.id,
                    quota: lease.quota,
                    create_attempted_at: null,
                    deleted_at: null,
                    last_cleanup_at: null,
                    expires_at: { gt: new Date() },
                },
                data: { create_attempted_at: new Date() },
            });
            if (attempt.count !== 1) return null;
            try {
                await createTokenForCustomer(auth, {
                    name: lease.token_name,
                    group: lease.newapi_group,
                    model_limits_enabled: true,
                    model_limits: lease.model_slug,
                    expired_time: expirySeconds(lease),
                    unlimited_quota: lease.quota === null,
                    remain_quota: lease.quota ?? 0,
                });
            } catch {
                // A lost acknowledgement may have created the token. Recover by owner and name.
            }
        }

        const id = lease.newapi_token_id ?? (await findRoundTokenId(auth, lease.token_name));
        if (id === null) return null;
        const token = await readRoundToken(auth, lease, id);
        if (!token || !(await recordTokenId(lease, id))) return null;
        if (
            token.status !== 1 ||
            token.expired_time * 1000 <= Date.now() ||
            (lease.quota !== null && token.remain_quota <= 0) ||
            token.used_quota < 0 ||
            // Native new-api accounts usage even for unlimited keys, which start with zero remain.
            token.remain_quota + token.used_quota !== (lease.quota ?? 0)
        ) {
            return null;
        }
        return { lease, id, auth };
    } catch {
        return null;
    }
}

type Prepared = NonNullable<Awaited<ReturnType<typeof prepareCredential>>>;
async function finishCredential({ lease, id, auth }: Prepared, raw: string) {
    try {
        if (typeof raw !== 'string' || !/^(?:sk-)?[A-Za-z0-9]{48}$/.test(raw)) return null;
        const secret = raw.replace(/^sk-/, '');
        if (expirySeconds(lease) * 1000 <= Date.now() || !(await storeRefundIdentity(lease, id, secret))) return null;
        return { key: formatTokenForDisplay(secret), newapiUserId: auth.userId, newapiTokenId: id };
    } catch {
        // Provider errors may include credential-bearing response bodies.
        return null;
    }
}

export async function getRoundCredential(
    candidate: Lease,
): Promise<{ key: string; newapiUserId: number; newapiTokenId: number } | null> {
    const prepared = await prepareCredential(candidate);
    if (!prepared) return null;
    try {
        return await finishCredential(prepared, await getTokenKey(prepared.auth, prepared.id));
    } catch {
        return null;
    }
}

/** Prepare leases sequentially so an owner-scoped token list is stable across pages. */
export async function getProbeCredentials(leases: Lease[]) {
    const result = new Map<string, NonNullable<Awaited<ReturnType<typeof finishCredential>>>>();
    if (
        !leases.length ||
        leases.length > 32 ||
        leases.some(
            (l) =>
                l.config_id !== null ||
                l.quota === null ||
                l.portal_user_id !== leases[0].portal_user_id ||
                l.newapi_user_id !== leases[0].newapi_user_id,
        )
    )
        return result;
    const account = await findQualityMonitorAccount(leases[0].portal_user_id);
    if (
        !account ||
        account.portalUserId !== leases[0].portal_user_id ||
        account.auth.userId !== leases[0].newapi_user_id
    )
        return result;
    const identity = await getTokenRevocationCustomerIdentity(account.auth);
    if (identity.status !== 1 || identity.id !== account.auth.userId) return result;
    const batch = { auth: account.auth, ownerId: account.portalUserId, before: await ownerTokens(account.auth) };
    const prepared: Prepared[] = [];
    for (const lease of leases) {
        const current = await prepareCredential(lease, batch);
        if (
            current &&
            current.lease.config_id === null &&
            current.lease.portal_user_id === lease.portal_user_id &&
            current.auth.userId === lease.newapi_user_id
        )
            prepared.push(current);
    }
    if (!prepared.length) return result;
    const keys = await getProbeTokenKeys(
        prepared[0].auth,
        prepared.map((p) => p.id),
    );
    for (const item of prepared) {
        const credential = await finishCredential(item, keys[item.id]);
        if (credential) result.set(item.lease.id, credential);
    }
    return result;
}

async function finalizeRevocation(lease: Lease, id: number | null): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
        const changed = await tx.modelQualityRoundKey.updateMany({
            where: {
                id: lease.id,
                quota: lease.quota,
                deleted_at: null,
                create_attempted_at: lease.create_attempted_at,
                last_cleanup_at: lease.last_cleanup_at,
                newapi_token_id: id,
            },
            data: { deleted_at: new Date() },
        });
        if (changed.count !== 1) return false;
        if (id !== null) {
            await tx.newApiToken.deleteMany({ where: { ...mirrorOwner(lease, id), status: 'disabled' } });
        }
        return true;
    });
}

export async function deleteRoundCredential(candidate: Lease): Promise<boolean> {
    try {
        const lease = await prisma.modelQualityRoundKey.findUnique({ where: { id: candidate.id } });
        if (!lease || !isRoundLease(lease) || lease.quota !== candidate.quota) return false;
        if (lease.deleted_at) return true;
        if (lease.last_cleanup_at === null) return false;
        if (!lease.create_attempted_at) {
            return lease.newapi_token_id === null && (await finalizeRevocation(lease, null));
        }

        const account = await loadQualityMonitorAccount(lease.portal_user_id);
        if (account?.portalUserId !== lease.portal_user_id || account.auth.userId !== lease.newapi_user_id)
            return false;
        const { auth } = account;
        const identity = await getTokenRevocationCustomerIdentity(auth);
        if (identity.id !== lease.newapi_user_id || identity.status !== 1) return false;

        const id = lease.newapi_token_id ?? (await findRoundTokenId(auth, lease.token_name));
        // An unknown create may still settle. Keep it searchable until the bounded key lifetime has elapsed.
        if (id === null) return expirySeconds(lease) * 1000 <= Date.now() && (await finalizeRevocation(lease, null));
        const target = { tokenId: id, ownerId: lease.newapi_user_id };
        const before = await inspectStoredCustomerToken(auth, target);
        if (before.state === 'missing') return lease.newapi_token_id === id && (await finalizeRevocation(lease, id));

        // Full readback is required immediately before DELETE, even when the token ID was already persisted.
        const token = await readRoundToken(auth, lease, id);
        if (!token || !(await recordTokenId(lease, id))) return false;
        try {
            await deleteTokenForCustomerStrict(auth, id);
        } catch {
            // A DELETE failure can also be ambiguous. Require an independent owner-scoped read.
        }
        const after = await inspectStoredCustomerToken(auth, target);
        return after.state === 'missing' && (await finalizeRevocation(lease, id));
    } catch {
        return false;
    }
}

/** Dedicated probes only. Scope is read back before the batch, and a second complete owner listing is
 * required after deletion. A dropped acknowledgement may still have removed only part of the batch. */
export async function cleanupProbeLeases(candidates: Lease[]) {
    if (!candidates.length || candidates.length > 32) return;
    const leases: Lease[] = [];
    for (const candidate of candidates) {
        const current = await prisma.modelQualityRoundKey.findUnique({ where: { id: candidate.id } });
        if (
            !current ||
            current.config_id !== null ||
            current.quota === null ||
            !isRoundLease(current) ||
            current.deleted_at ||
            !current.last_cleanup_at
        )
            continue;
        if (
            current.portal_user_id !== candidates[0].portal_user_id ||
            current.newapi_user_id !== candidates[0].newapi_user_id
        )
            continue;
        if (!current.create_attempted_at) {
            if (current.newapi_token_id === null) await finalizeRevocation(current, null);
            continue;
        }
        leases.push(current);
    }
    if (!leases.length) return;
    const account = await loadQualityMonitorAccount(leases[0].portal_user_id);
    if (
        !account ||
        account.portalUserId !== leases[0].portal_user_id ||
        account.auth.userId !== leases[0].newapi_user_id
    )
        return;
    const { auth } = account;
    const identity = await getTokenRevocationCustomerIdentity(auth);
    if (identity.id !== auth.userId || identity.status !== 1) return;
    const before = await ownerTokens(auth);
    const approved = new Map<number, Lease>();
    for (const lease of leases) {
        const found = uniqueTokenId(before, lease.token_name);
        const id = lease.newapi_token_id ?? found;
        if (id === null) {
            if (expirySeconds(lease) * 1000 <= Date.now()) await finalizeRevocation(lease, null);
            continue;
        }
        const row = before.find((t) => t.id === id);
        if (!row) {
            if (found === null && lease.newapi_token_id === id) await finalizeRevocation(lease, id);
            continue;
        }
        const token = NewApiTokenSchema.safeParse(row);
        if (
            found !== id ||
            !token.success ||
            !hasRoundScope(token.data, lease, id) ||
            !(await recordTokenId(lease, id))
        )
            continue;
        approved.set(id, lease);
    }
    if (!approved.size) return;
    try {
        await revokeProbeBatch(auth, [...approved.keys()]);
    } catch {
        /* Re-read the owner inventory even on a lost acknowledgement. */
    }
    const after = await ownerTokens(auth);
    for (const [id, lease] of approved) {
        if (!after.some((token) => token.id === id || token.name === lease.token_name))
            await finalizeRevocation(lease, id);
    }
}
