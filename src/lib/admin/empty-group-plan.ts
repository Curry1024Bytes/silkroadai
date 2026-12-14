import 'server-only';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { mirrorsNewApiGroups } from '@/lib/channel-group-source';
import { customerPricingKeyHash } from '@/lib/customer-pricing/identity';
import { PLATFORM_TENANT_ID as tenant_id } from './tenant-scope';
import { digest, ensure, inventory, type Inventory, type Change } from './empty-group-source';
import { retirementTenantScope } from './channel-group-retirement-scope';

export type Choice = { mode: 'revoke' | 'migrate'; targetId: string | null; accountId: string | null };
type Db = Prisma.TransactionClient;
export type KeyItem = {
    kind: 'customer' | 'system';
    id: number;
    owner: number;
    user: string;
    localId: string;
    hash: string;
    status: number;
    localStatus: string;
};
type Destination = { id: string; key: string; name: string; ratio: number; models: number; signature: string };
export type Plan = {
    version: 2;
    groupId: string;
    tier: string;
    name: string;
    choice: Choice;
    target: Destination | null;
    account: Destination | null;
    keys: KeyItem[];
    accounts: Inventory['accounts'];
    changes: Change[];
    cursor: number;
    started: boolean;
    proof: string | null;
    ratio: number | null;
};
export type Impact = {
    name: string;
    customers: number;
    customerKeys: number;
    systemKeys: number;
    archived: number;
    models: number;
    channels: number;
    accounts: number;
    admins: number;
    options: number;
    targets: Destination[];
    ratio: number | null;
    issues: string[];
    previewToken: string;
};
export async function sourceGroup(db: Db, id: string) {
    ensure(mirrorsNewApiGroups(tenant_id), '镜像管理未启用。');
    const source = await db.channelGroup.findFirst({ where: { id, tenant_id, upstream_present: true } });
    ensure(source, '未找到平台在用分组，请刷新。');
    return source;
}
const membership = retirementTenantScope(tenant_id);
export async function localKeys(db: Db, tier: string) {
    const keys = await db.newApiToken.findMany({
        where: { tier },
        select: {
            id: true,
            status: true,
            user_id: true,
            newapi_token_id: true,
            newapi_token_value: true,
            user: {
                select: { tenant_id: true, newapi_user_id: true, newapi_access_token: true, allowed_tier_keys: true },
            },
        },
        orderBy: { newapi_token_id: 'asc' },
    });
    const internal = await db.customerPricingTokenIdentity.findMany({
        where: { tier_key: tier },
        select: { user_id: true, token_id: true, key_hash: true },
        orderBy: { token_id: 'asc' },
    });
    const users = await db.user.findMany({
        where: { id: { in: internal.map((t) => t.user_id) }, ...membership },
        select: { id: true, newapi_user_id: true, newapi_access_token: true },
    });
    return { keys, internal, users };
}
function has(map: Prisma.JsonValue, key: string) {
    return !!map && typeof map === 'object' && Object.hasOwn(map, key);
}
export async function inspectScope(db: Db, id: string, live: Inventory) {
    const g = await sourceGroup(db, id),
        tier = g.key,
        name = g.newapi_group;
    const issues: string[] = [];
    if (g.is_default || ['default', 'auto', ''].includes(name) || /^(partner-|__)/.test(name))
        issues.push('请先更换默认分组。系统保留分组不能删除。');
    const groups = await db.channelGroup.findMany({
        where: { tenant_id, upstream_present: true, enabled: true },
        orderBy: { tier_level: 'asc' },
    });
    if (!groups.some((row) => row.is_default && row.id !== g.id)) issues.push('请先设置其他可用默认分组。');
    const catalog = await db.catalogModel.findMany({
        where: membership,
        select: {
            slug: true,
            enabled: true,
            archived: true,
            pricing_draft: true,
            upstream_map: true,
            pending_upstream_map: true,
        },
    });
    const models = new Set([
        ...catalog
            .filter((m) => (m.enabled && has(m.upstream_map, tier)) || has(m.pending_upstream_map, tier))
            .map((m) => m.slug),
        ...live.routes.filter((r) => r.name === name).map((r) => r.model),
    ]).size;
    const channels = new Set([
        ...g.newapi_channel_ids,
        ...live.channels.filter((c) => c.name === name).map((c) => c.id),
    ]).size;
    if (models || channels) issues.push('请先在 new-api 解除渠道关联，并同步清空模型和待定价映射。');
    const refs = await Promise.all([
        db.channelGroup.count({ where: { id: { not: id }, newapi_group: name, upstream_present: true } }),
        db.user.count({ where: { allowed_tier_keys: { has: tier } } }),
        db.customerProvisioningJob.count({
            where: { OR: [{ tier_key: tier }, { newapi_group: name }], completed_at: null },
        }),
        db.customerPricingBinding.count({
            where: { OR: [{ tier_key: tier }, { public_group: name }], status: { notIn: ['removed', 'deleted'] } },
        }),
        db.customerModelBillingGroup.count({
            where: { OR: [{ tier_key: tier }, { public_group: name }], status: { notIn: ['removed', 'deleted'] } },
        }),
        db.userTierMultiplier.count({
            where: {
                enabled: true,
                OR: [{ tier_key: tier }, { newapi_billing_group: name }, { original_newapi_user_group: name }],
            },
        }),
        db.pricingSaleRule.count({ where: { tier_key: tier, enabled: true } }),
        db.pricingBillingGroup.count({ where: { OR: [{ tier_key: tier }, { newapi_group: name }] } }),
        db.customerOfficialPriceRule.count({ where: { tier_key: tier } }),
    ]);
    const names = [
        '其他分组',
        '客户分组白名单',
        '待完成开户',
        '客户定价绑定',
        '模型计费分组',
        '客户倍率',
        '售价规则',
        '独立计费组',
        '客户官方价规则',
    ];
    refs.forEach((n, i) => {
        if (n) issues.push(`${names[i]}仍有 ${n} 项关联，请先解除。`);
    });
    const targets: Destination[] = [];
    for (const row of groups) {
        const n = row.newapi_group;
        const label = live.labels[n],
            ratio = live.ratios[n];
        if (
            row.id === id ||
            n === name ||
            n === 'auto' ||
            typeof label !== 'string' ||
            label.trim().startsWith('@') ||
            typeof ratio !== 'number' ||
            !row.newapi_channel_ids.length
        )
            continue;
        const routes = live.routes.filter(
            (r) => r.enabled && r.name === n && row.newapi_channel_ids.includes(r.channel),
        );
        const available = catalog
            .filter(
                (m) =>
                    m.enabled &&
                    !m.archived &&
                    !m.pricing_draft &&
                    has(m.upstream_map, row.key) &&
                    routes.some((r) => r.model === m.slug),
            )
            .map((m) => m.slug)
            .sort();
        if (available.length)
            targets.push({
                id: row.id,
                key: row.key,
                name: n,
                ratio,
                models: available.length,
                signature: digest([routes, available, row.billing_unit]),
            });
    }
    return { g, targets, models, channels, issues };
}
export async function buildPlan(db: Db, id: string, choice: Choice, live: Inventory) {
    const { g, targets, models, channels, issues } = await inspectScope(db, id, live);
    const name = g.newapi_group,
        tier = g.key;
    const target = targets.find((t) => t.id === choice.targetId) ?? null,
        account = targets.find((t) => t.id === choice.accountId) ?? null;
    if (choice.mode === 'migrate' ? !target : choice.targetId !== null) issues.push('请选择仍可用的 Key 接收分组。');
    if (live.accounts.length ? !account : choice.accountId !== null) issues.push('请明确选择账号接收分组。');
    if (live.accounts.some((a) => a.inherited)) issues.push('关联账号有继承分组或自动路由的 Key，请先单独核对。');
    if (
        live.accounts.length &&
        (await db.user.count({ where: { newapi_user_id: { in: live.accounts.map((a) => a.id) }, NOT: membership } }))
    )
        issues.push('存在其他租户账号，不能跨租户处理。');
    const { keys, internal, users } = await localKeys(db, tier);
    const items: KeyItem[] = [];
    for (const t of live.tokens) {
        const key = keys.find((k) => k.newapi_token_id === t.id),
            system = internal.find((k) => k.token_id === t.id);
        const owner = system ? users.find((u) => u.id === system.user_id) : key?.user;
        if (
            t.name !== name ||
            !!key === !!system ||
            !owner?.newapi_access_token ||
            owner.newapi_user_id !== t.owner ||
            (key?.user.tenant_id && key.user.tenant_id !== tenant_id)
        ) {
            issues.push('发现未登记、跨租户、自动路由或归属不一致的 Key，请先核实。');
            continue;
        }
        if (key && target && key.user.allowed_tier_keys.length && !key.user.allowed_tier_keys.includes(target.key))
            issues.push('客户白名单不允许迁入该组。');
        if (key && target && (!t.unlimited || t.restricted || key.status !== 'active' || t.status !== 1))
            issues.push('存在限额、过期、模型限制或状态异常的 Key，不能安全迁移，请先核实。');
        const hash = system?.key_hash ?? customerPricingKeyHash(key!.newapi_token_value);
        if (t.fingerprint !== hash) issues.push('两端 Key 指纹不一致，请先核实。');
        items.push({
            kind: system ? 'system' : 'customer',
            id: t.id,
            owner: t.owner,
            user: key?.user_id ?? system!.user_id,
            localId: key?.id ?? '',
            hash,
            status: t.status,
            localStatus: key?.status ?? '',
        });
    }
    if (target) {
        const where = {
            user_id: { in: items.filter((k) => k.kind === 'customer').map((k) => k.user) },
            tier_key: target.key,
        };
        if (
            (await db.customerPricingBinding.count({
                where: { ...where, status: { notIn: ['removed', 'deleted'] } },
            })) ||
            (await db.userTierMultiplier.count({ where: { ...where, enabled: true } })) ||
            (await db.customerOfficialPriceRule.count({ where }))
        )
            issues.push('目标分组有客户专属定价，请先单独核对。');
    }
    const absent = keys.filter((k) => !items.some((t) => t.localId === k.id));
    if (absent.some((k) => k.status === 'active') || internal.some((k) => !items.some((t) => t.id === k.token_id)))
        issues.push('本地有效 Key 与远端记录不一致，请核对归属。');
    if (!live.changes.length) issues.push('未发现可清理的分组设置，请刷新目录。');
    const ratio = typeof live.ratios[name] === 'number' ? live.ratios[name] : null;
    const plan: Plan = {
        version: 2,
        groupId: id,
        tier,
        name,
        choice,
        target,
        account,
        keys: items,
        accounts: live.accounts,
        changes: live.changes,
        cursor: 0,
        started: false,
        proof: null,
        ratio,
    };
    const customer = items.filter((k) => k.kind === 'customer');
    const impact: Impact = {
        name,
        customers: new Set(customer.map((k) => k.user)).size,
        customerKeys: customer.length,
        systemKeys: items.length - customer.length,
        archived: absent.length,
        models,
        channels,
        accounts: live.accounts.length,
        admins: live.accounts.filter((u) => u.role >= 10).length,
        options: live.changes.length,
        targets,
        ratio,
        issues: [...new Set(issues)],
        previewToken: '',
    };
    return { plan, impact };
}
export async function previewPlan(id: string, choice: Choice) {
    const g = await sourceGroup(prisma, id);
    const live = await inventory(g.newapi_group);
    const preview = await buildPlan(prisma, id, choice, live);
    ensure(preview.plan.name === g.newapi_group);
    return preview;
}
