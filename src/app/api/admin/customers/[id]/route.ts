import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { PLATFORM_TENANT_ID, tenantScope } from '@/lib/admin/tenant-scope';
import { quotaToCny } from '@/lib/newapi/client';
import { getQuotaWithCache } from '@/lib/newapi/quota-cache';
import { billingSourceIsPortal } from '@/lib/billing/billing-source';
import { isPartnerApplicant } from '@/lib/order/partner-funding';
import { isPublicPartnerActivationEnabled } from '@/lib/order/partner-activation-access';
import { PARTNER_OFFLINE_PAYMENT } from '@/lib/order/partner-types';

export const runtime = 'nodejs';

/**
 * GET /api/admin/customers/[id] — P6b-2 只读客户详情(tenant-scoped + IDOR 校验)。
 *
 * ⚠️ IDOR 防护:按 id 查 user **必带** `tenantScope(admin)` —— partner admin 查别租户
 * 的 user → findFirst 拿不到 → 404(死线 §6)。详情内容全部 tenant-derived(key/用量/
 * 充值都经 user_id 关联,而该 user 已确认属于本租户)。**纯只读,不显示 sk 明文**
 * (gotcha #11/#13:只读 Prisma,不调 new-api `GET /api/user/token`)。
 */
const USAGE_WINDOW_DAYS = 30;
const RECHARGE_LIMIT = 50;
const LEDGER_LIMIT = 20; // P4c-1: recent ¥账本 entries shown on the detail page

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const admin = await resolveAdmin(request, 'admin');
    if (!admin) return unauthorizedResponse(request);

    const { id } = await params;

    const user = await prisma.user.findFirst({
        where: { id, ...tenantScope(admin) },
        select: {
            id: true,
            email: true,
            nickname: true,
            admin_alias: true,
            status: true,
            role: true,
            tenant_id: true,
            created_at: true,
            last_login_at: true,
            newapi_quota_cache: true,
            newapi_used_quota_cache: true,
            newapi_cached_at: true,
            newapi_user_id: true,
            newapi_username: true,
            billing_mode: true, // P4c-4: 决定显示「迁移到 portal」还是「回滚到 newapi」
        },
    });
    if (!user) return NextResponse.json({ error: '客户不存在' }, { status: 404 });

    // 头部「余额 / 累计消费」走 live-refetch-on-miss(getQuotaWithCache,镜像客户端
    // /balance):缓存新鲜→读缓存,缓存空/过期→打 new-api 刷新并写回。直接读
    // newapi_quota_cache 列会把 null 当 ¥0 显示 —— 而充值 / 迁移翻号都会把缓存清成
    // null(executeRecharge + billing-migration),于是头部显示 ¥0 但客户真实有余额
    // (2026-06-13 实操踩坑:migrate-out 后真实 ¥3653 头部却 ¥0)。new-api 不可达且
    // 无缓存兜底 → 优雅回落到缓存列(很可能是 0),不让详情页 500。
    let balanceCny = Math.max(0, quotaToCny(Number(user.newapi_quota_cache ?? 0)));
    let usedCny = quotaToCny(Number(user.newapi_used_quota_cache ?? 0));
    let balanceCachedAt: Date | null = user.newapi_cached_at;
    try {
        const snap = await getQuotaWithCache(user.id);
        balanceCny = Math.max(0, quotaToCny(snap.remain_quota));
        usedCny = quotaToCny(snap.used_quota);
        if (snap.source !== 'fallback') balanceCachedAt = new Date();
    } catch (err) {
        console.warn(
            '[admin/customers/[id]] live quota refetch failed, showing cached column:',
            err instanceof Error ? err.message : err,
        );
    }

    const usageStart = new Date(Date.now() - USAGE_WINDOW_DAYS * 24 * 60 * 60 * 1_000);

    const [keys, usageByModel, recharges, account] = await Promise.all([
        prisma.newApiToken.findMany({
            where: { user_id: id },
            orderBy: { created_at: 'desc' },
            select: { id: true, key_alias: true, tier: true, status: true, created_at: true },
        }),
        prisma.usageRecord.groupBy({
            by: ['model_slug', 'tier'],
            where: { user_id: id, log_created_at: { gte: usageStart } },
            _sum: { cost_cny: true },
            _count: { _all: true },
        }),
        prisma.rechargeLog.findMany({
            where: { user_id: id },
            orderBy: { created_at: 'desc' },
            take: RECHARGE_LIMIT,
            select: { id: true, amount: true, source: true, note: true, created_at: true },
        }),
        // P4c-1 portal ¥账本(零客户影响:多数客户无 Account 行 → null → 余额 0)。
        prisma.account.findUnique({
            where: { user_id: id },
            select: {
                balance_cny: true,
                entries: {
                    orderBy: { created_at: 'desc' },
                    take: LEDGER_LIMIT,
                    select: {
                        id: true,
                        kind: true,
                        amount_cny: true,
                        balance_after: true,
                        ref: true,
                        note: true,
                        created_at: true,
                    },
                },
            },
        }),
    ]);

    const tierKeys = [...new Set([...keys.map((key) => key.tier), ...usageByModel.map((row) => row.tier)])];
    const tenantId = user.tenant_id ?? PLATFORM_TENANT_ID;
    const groupLabels = tierKeys.length
        ? await prisma.channelGroup.findMany({
              where: { key: { in: tierKeys }, tenant_id: { in: [...new Set([tenantId, PLATFORM_TENANT_ID])] } },
              select: { tenant_id: true, key: true, newapi_group: true, display_name: true },
          })
        : [];
    const tenantGroups = new Map(
        groupLabels.filter((group) => group.tenant_id === tenantId).map((group) => [group.key, group]),
    );
    const platformGroups = new Map(
        groupLabels.filter((group) => group.tenant_id === PLATFORM_TENANT_ID).map((group) => [group.key, group]),
    );
    function describeGroup(group: (typeof groupLabels)[number] | undefined) {
        return group ? { name: group.newapi_group, description: group.display_name } : null;
    }

    const canSetPartner =
        admin.role === 'superadmin' &&
        isPartnerApplicant(user) &&
        ((await isPublicPartnerActivationEnabled()) ||
            Boolean(
                await prisma.order.findFirst({
                    where: {
                        user_id: id,
                        orderType: 'partner_activation',
                        paymentType: PARTNER_OFFLINE_PAYMENT,
                        status: 'PENDING',
                        paidAt: null,
                    },
                    select: { id: true },
                }),
            ));
    return NextResponse.json({
        customer: {
            id: user.id,
            email: user.email,
            nickname: user.nickname,
            admin_alias: user.admin_alias,
            status: user.status,
            created_at: user.created_at,
            last_login_at: user.last_login_at,
            balance_cny: balanceCny,
            used_cny: usedCny,
            balance_cached_at: balanceCachedAt,
            newapi_user_id: user.newapi_user_id,
            newapi_username: user.newapi_username,
            billing_mode: user.billing_mode, // P4c-4: 'newapi' | 'portal'
        },
        // flip-guardrail:全局闸是否为 portal。前端据此灰掉「迁移到 portal」钮(闸关时翻 portal 路由 409)。
        billing_source_portal: billingSourceIsPortal(),
        can_set_partner: canSetPartner,
        keys: keys.map((k) => ({
            id: k.id,
            key_alias: k.key_alias,
            tier: k.tier,
            billing_group: describeGroup(platformGroups.get(k.tier) ?? tenantGroups.get(k.tier)),
            status: k.status,
            created_at: k.created_at,
        })),
        usage_by_model: usageByModel
            .map((g) => ({
                model_slug: g.model_slug,
                tier: g.tier,
                billing_group: describeGroup(tenantGroups.get(g.tier) ?? platformGroups.get(g.tier)),
                calls: g._count._all,
                cost_cny: Number(g._sum.cost_cny ?? 0),
            }))
            .sort((a, b) => b.calls - a.calls),
        recharges: recharges.map((r) => ({
            id: r.id,
            amount: Number(r.amount),
            source: r.source,
            note: r.note,
            created_at: r.created_at,
        })),
        // P4c-1 portal ¥账本(权威 = Account.balance_cny;无 Account → ¥0)。
        ledger: {
            balance_cny: Number(account?.balance_cny ?? 0),
            entries: (account?.entries ?? []).map((e) => ({
                id: e.id,
                kind: e.kind,
                amount_cny: Number(e.amount_cny),
                balance_after: Number(e.balance_after),
                ref: e.ref,
                note: e.note,
                created_at: e.created_at,
            })),
        },
        usage_window_days: USAGE_WINDOW_DAYS,
    });
}

const aliasInput = z.strictObject({ admin_alias: z.string().trim().max(80).nullable() });

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const admin = await resolveAdmin(request, 'admin');
    if (!admin) return unauthorizedResponse(request);

    const { id } = await params;
    if (!z.guid().safeParse(id).success) return NextResponse.json({ error: '客户不存在' }, { status: 404 });

    const parsed = aliasInput.safeParse(await request.json().catch(() => null));
    if (!parsed.success || parsed.data.admin_alias?.includes('\0')) {
        return NextResponse.json({ error: 'invalid_alias' }, { status: 400 });
    }
    const alias = parsed.data.admin_alias || null;
    const updated = await prisma.user.updateMany({
        where: { id, ...tenantScope(admin) },
        data: { admin_alias: alias },
    });
    if (updated.count !== 1) return NextResponse.json({ error: '客户不存在' }, { status: 404 });
    return NextResponse.json({ admin_alias: alias });
}
