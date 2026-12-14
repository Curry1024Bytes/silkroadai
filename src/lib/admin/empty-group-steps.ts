import 'server-only';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { customerPricingKeyHash } from '@/lib/customer-pricing/identity';
import {
    getTokenForCustomer,
    getTokenKey,
    getPricingGroupRatiosForCustomer,
    NewApiTokenSchema,
    updateTokenForCustomer,
    getUser,
    updateUser,
} from '@/lib/newapi/client';
import {
    inspectCustomerTokenForRevocation,
    revokeVerifiedCustomerToken,
    confirmPreviouslyAbsentCustomerToken,
} from '@/lib/newapi/token-revocation';
import { systemTokenName } from '@/lib/newapi/system-token-name';
import { invalidateSystemTokenCache } from '@/lib/newapi/system-token';
import { retirementTenantScope } from './channel-group-retirement-scope';
import { PLATFORM_TENANT_ID } from './tenant-scope';
import { digest, ensure, type Inventory } from './empty-group-source';
import { inspectScope, type KeyItem, type Plan } from './empty-group-plan';

export function steps(p: Plan) {
    return [
        ...p.keys.map((key) => ({ kind: 'key' as const, key })),
        ...p.accounts.map((account) => ({ kind: 'account' as const, account })),
        ...p.changes.map((option) => ({ kind: 'option' as const, option })),
    ];
}
export function checkInventory(p: Plan, live: Inventory) {
    const fail = '远端 Key、账号或分组设置出现预览以外的变化，已暂停。';
    const known = new Set(p.keys.map((k) => k.id));
    ensure(live.tokens.every((t) => known.has(t.id)) && live.accounts.length === p.accounts.length, fail);
    for (const [index, k] of p.keys.entries()) {
        const remote = live.tokens.find((t) => t.id === k.id);
        if (remote) {
            ensure(remote.fingerprint === k.hash, fail);
            if (k.kind === 'customer' && p.target) ensure(remote.unlimited && !remote.restricted, fail);
        }
        const original = remote?.name === p.name && remote.owner === k.owner && remote.status === k.status;
        const expected =
            k.kind === 'customer' && p.target
                ? remote?.name === p.target.name && remote.owner === k.owner && remote.status === k.status
                : !remote &&
                  live.deleted.some(
                      (t) => t.id === k.id && t.owner === k.owner && t.name === p.name && t.fingerprint === k.hash,
                  );
        ensure(index < p.cursor ? expected : original || (p.started && index === p.cursor && expected), fail);
    }
    for (const [i, a] of p.accounts.entries()) {
        const index = p.keys.length + i;
        const current = live.accounts.find((r) => r.id === a.id);
        ensure(current && !current.inherited && current.role === a.role, fail);
        ensure(
            index < p.cursor
                ? current.name === p.account?.name
                : current.name === p.name || (p.started && index === p.cursor && current.name === p.account?.name),
            fail,
        );
    }
    const done = Math.max(0, p.cursor - p.keys.length - p.accounts.length);
    const remaining = p.changes.slice(done);
    ensure(
        digest(live.changes) === digest(remaining) ||
            (p.started &&
                p.cursor >= p.keys.length + p.accounts.length &&
                digest(live.changes) === digest(remaining.slice(1))),
        fail,
    );
    for (const c of p.changes.slice(0, done)) ensure(digest(live.values.get(c.key)) === c.after, fail);
    ensure(
        !live.channels.some((c) => c.name === p.name) && !live.routes.some((r) => r.name === p.name),
        '分组重新关联了渠道或模型，已暂停。',
    );
}
export async function checkScope(db: Prisma.TransactionClient, p: Plan, live: Inventory) {
    const { g, issues, targets } = await inspectScope(db, p.groupId, live);
    ensure(g.key === p.tier && g.newapi_group === p.name && !issues.length, issues[0]);
    for (const d of [p.target, p.account])
        if (d)
            ensure(
                targets.some((row) => digest(row) === digest(d)),
                '接收分组的可用模型、倍率或计费单位有变化。',
            );
    const remaining = p.keys.slice(p.cursor);
    ensure(
        !(await db.newApiToken.count({
            where: {
                tier: p.tier,
                status: 'active',
                id: { notIn: remaining.filter((k) => k.kind === 'customer').map((k) => k.localId) },
            },
        })) &&
            !(await db.customerPricingTokenIdentity.count({
                where: {
                    tier_key: p.tier,
                    token_id: { notIn: remaining.filter((k) => k.kind === 'system').map((k) => k.id) },
                },
            })),
        '出现预览以外的本地 Key，已暂停。',
    );
    checkInventory(p, live);
}
const scope = retirementTenantScope(PLATFORM_TENANT_ID);
async function keyContext(p: Plan, k: KeyItem) {
    const user = await prisma.user.findFirst({
        where: { id: k.user, newapi_user_id: k.owner, ...scope },
        select: {
            newapi_access_token: true,
            allowed_tier_keys: true,
            newapi_system_token_id: true,
            newapi_system_token_value: true,
        },
    });
    ensure(user?.newapi_access_token, '缺少客户授权，无法核对 Key。');
    const auth = { accessToken: user.newapi_access_token, userId: k.owner };
    if (k.kind === 'customer') {
        const key = await prisma.newApiToken.findFirst({
            where: { id: k.localId, user_id: k.user, newapi_token_id: k.id, tier: p.tier },
            select: { newapi_token_value: true, status: true },
        });
        ensure(
            key && key.status === k.localStatus && customerPricingKeyHash(key.newapi_token_value) === k.hash,
            '客户 Key 已变化。',
        );
        if (p.target) {
            ensure(
                !user.allowed_tier_keys.length || user.allowed_tier_keys.includes(p.target.key),
                '客户白名单不允许迁入该组。',
            );
            const ratios = await getPricingGroupRatiosForCustomer(auth);
            ensure(ratios[p.target.name] === p.target.ratio, '客户实际倍率与所选目标不一致，请先核对客户定价。');
        }
        return { auth, wire: key.newapi_token_value };
    }
    const entry = await prisma.customerPricingTokenIdentity.findFirst({
        where: { user_id: k.user, token_id: k.id, tier_key: p.tier, key_hash: k.hash },
    });
    ensure(entry, '内部 Key 归属已变化。');
    const wire = user.newapi_system_token_id === String(k.id) ? user.newapi_system_token_value : null;
    if (wire) ensure(customerPricingKeyHash(wire) === k.hash, '内部 Key 缓存与归属记录不一致。');
    return { auth, wire };
}
function tokenSettings(token: ReturnType<typeof NewApiTokenSchema.parse>) {
    return digest([
        token.name,
        token.status,
        token.expired_time,
        token.unlimited_quota,
        token.remain_quota,
        token.model_limits_enabled,
        token.model_limits,
        token.allow_ips ?? null,
        token.cross_group_retry,
        token.auto_groups ?? [],
    ]);
}
export async function processKey(p: Plan, k: KeyItem, live: Inventory, begin: (proof?: string) => Promise<void>) {
    const { auth, wire } = await keyContext(p, k);
    const target = { ownerId: k.owner, tokenId: k.id, group: p.name };
    const current = live.tokens.find((t) => t.id === k.id);
    if (!current) {
        ensure(p.started, '远端记录缺失，请重新核对。');
        if (wire)
            await confirmPreviouslyAbsentCustomerToken(auth, target, {
                kind: 'portal_stored_link',
                ownerId: k.owner,
                tokenId: k.id,
                apiKey: wire,
            });
        // Hash-only system credentials cannot be fetched after DELETE. checkInventory also
        // requires the matching database tombstone (owner, id, group and fingerprint).
        else ensure((await inspectCustomerTokenForRevocation(auth, target)).state === 'missing', '内部 Key 尚未撤销。');
        return;
    }
    const inspect = await inspectCustomerTokenForRevocation(auth, { ...target, group: current.name });
    ensure(inspect.state === 'present' && inspect.token.status === k.status);
    const token = NewApiTokenSchema.parse(await getTokenForCustomer(auth, k.id));
    ensure(token.id === k.id && token.user_id === k.owner && token.group === current.name && token.status === k.status);
    if (k.kind === 'customer' && p.target) {
        ensure(
            token.unlimited_quota && !token.cross_group_retry && !token.auto_groups?.length,
            '仅支持普通固定分组的无限额度 Key 迁移。',
        );
        if (token.group === p.target.name) {
            ensure(p.started && p.proof === tokenSettings(token), '迁移后的 Key 配置与首次操作不一致。');
            return;
        }
        ensure(token.group === p.name);
        await begin(tokenSettings(token));
        await updateTokenForCustomer(auth, { ...token, group: p.target.name }, 10000);
        const after = NewApiTokenSchema.parse(await getTokenForCustomer(auth, k.id));
        ensure(
            after.id === k.id &&
                after.user_id === k.owner &&
                after.group === p.target.name &&
                tokenSettings(after) === tokenSettings(token),
            '迁移后 Key 配置未通过核对。',
        );
        return;
    }
    ensure(token.group === p.name);
    if (k.kind === 'system') ensure(token.name === systemTokenName(p.name), '系统 Key 名称不一致。');
    const credential = wire ?? (await getTokenKey(auth, k.id));
    ensure(customerPricingKeyHash(credential) === k.hash, '内部 Key 校验失败。');
    await revokeVerifiedCustomerToken(auth, target, inspect.token, credential, begin);
}
export async function recordKey(db: Prisma.TransactionClient, p: Plan, k: KeyItem) {
    if (k.kind === 'system') {
        const deleted = await db.customerPricingTokenIdentity.deleteMany({
            where: { token_id: k.id, user_id: k.user, tier_key: p.tier, key_hash: k.hash },
        });
        ensure(deleted.count === 1);
        await db.user.updateMany({
            where: { id: k.user, newapi_user_id: k.owner, newapi_system_token_id: String(k.id), ...scope },
            data: { newapi_system_token_id: null, newapi_system_token_value: null },
        });
        invalidateSystemTokenCache(k.user);
    } else {
        const key = await db.newApiToken.findFirst({
            where: {
                id: k.localId,
                user_id: k.user,
                newapi_token_id: k.id,
                tier: p.tier,
                user: { newapi_user_id: k.owner, ...scope },
            },
            select: { newapi_token_value: true, status: true },
        });
        ensure(key && key.status === k.localStatus && customerPricingKeyHash(key.newapi_token_value) === k.hash);
        await db.newApiToken.update({
            where: { id: k.localId },
            data: p.target ? { tier: p.target.key } : { status: 'disabled' },
        });
    }
}
export async function processAccount(
    p: Plan,
    account: Inventory['accounts'][number],
    begin: (proof?: string) => Promise<void>,
) {
    ensure(p.account);
    const read = async () => {
        const u = (await getUser(account.id)) as Awaited<ReturnType<typeof getUser>> & { remark?: unknown };
        ensure(
            u.id === account.id &&
                u.role === account.role &&
                typeof u.username === 'string' &&
                u.username.trim() &&
                typeof u.display_name === 'string' &&
                (u.remark === undefined || typeof u.remark === 'string'),
            '无法安全保留账号资料，请在 new-api 核对。',
        );
        return { id: u.id, username: u.username, display_name: u.display_name, remark: u.remark ?? '', group: u.group };
    };
    const user = await read();
    if (user.group === p.account.name) {
        ensure(p.started && p.proof === digest(user), '账号资料与首次操作不一致。');
        return;
    }
    ensure(user.group === p.name);
    const updated = { ...user, group: p.account.name };
    await begin(digest(updated));
    await updateUser(updated, 10000);
    ensure(digest(await read()) === digest(updated), '账号归属变更后核对失败。');
}
