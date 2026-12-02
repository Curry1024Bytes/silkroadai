import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { tenantScope, PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { pickEffectivePrice, toNum } from '@/lib/billing/cost';
import { computeMarginReport, type MarginRow } from '@/lib/billing/margin-report';

export const runtime = 'nodejs';

/**
 * GET /api/admin/billing-shadow — P4b-v2 对账报表(只读):零售 / 成本 / 毛利。
 *
 * ⚠️ 撤掉了 P4b-v1 的 "new-api quota → ¥" 基准。原因(operator 审 P4b 发现):**new-api 实扣 quota
 * 不是成本** —— 它只是 new-api 自己的 ModelRatio 配置 × token(而且我们一直把零售价 sync 进去 +
 * 旧脚本留下 stale 值),拿它当成本对账毫无意义。真实成本 = portal 目录里录的 `CatalogPrice.cost_cny_per_1m`。
 *
 * 新口径(brief §1):
 *   - 零售  = Σ cost_cny(仅 matched;UsageRecord.cost_cny 本就是 meter 时算的零售价)。
 *   - 成本  = Σ (cost_cny_per_1m × (input+output) tokens / 1e6),cost_cny_per_1m 取该 (tenant,slug,tier)
 *            当前 CatalogPrice(effective_from 最新一行)。new-api 日志只贡献 **token 数**。
 *   - 毛利  = 零售 − 成本;毛利率 = 毛利 / 零售;成本覆盖率 = 有成本价的 matched 记录 / matched 记录。
 *
 * 已知近似(brief §4,不藏):成本单一字段不分 in/out(按总 token 估);零售取 meter 时刻值、成本取
 * 当前价(价格已永久化,差≈0);成本取最新版本(历史窗内改过成本会轻微失真)。聚合数学见
 * `computeMarginReport`,毛利率在覆盖率<100% 时偏高 —— 由覆盖率卡 + 待补成本清单显式暴露。
 *
 * 守门:cookie + superadmin(P6b §0 平台级锁;static guardrail 强制此串)+ tenantScope。纯只读。
 */

/** 毛利率黄线:< 此值标黄;< 0(亏钱)标红。UI 复用此值。 */
const MARGIN_YELLOW_THRESHOLD = 0.2;

const num = (v: unknown): number => (v == null ? 0 : Number(v));

function rangeStart(period: string, now: Date): Date | null {
    if (period === 'all') return null;
    const days = period === '7d' ? 7 : 30;
    return new Date(now.getTime() - days * 24 * 60 * 60 * 1_000);
}

export async function GET(request: NextRequest) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);

    // period 白名单(防注入):7d / 30d / all,默认 30d。
    const raw = new URL(request.url).searchParams.get('period') ?? '30d';
    const period = raw === '7d' || raw === 'all' ? raw : '30d';
    const now = new Date();
    const start = rangeStart(period, now);
    const where = { ...tenantScope(admin), ...(start ? { log_created_at: { gte: start } } : {}) };

    // 1) 用量聚合 —— token 数(成本算料)+ 零售(matched 的 cost_cny)。一次 groupBy 含 user+tenant
    //    维度,roll up 出 byModel/byCustomer/byTenant/summary(避免 N 次查询)。
    const grouped = await prisma.usageRecord.groupBy({
        by: ['user_id', 'tenant_id', 'model_slug', 'tier', 'matched'],
        where,
        _sum: { cost_cny: true, input_tokens: true, output_tokens: true },
        _count: { _all: true },
    });

    // 2) 当前成本价 Map:(tenantNorm, slug, tier) → cost_cny_per_1m。一次性查本租户目录,避免 N+1。
    const catModels = await prisma.catalogModel.findMany({
        where: { ...tenantScope(admin) },
        select: {
            tenant_id: true,
            slug: true,
            prices: { select: { tier: true, cost_cny_per_1m: true, effective_from: true } },
        },
    });
    const costMap = new Map<string, number>();
    for (const cm of catModels) {
        const tNorm = cm.tenant_id ?? PLATFORM_TENANT_ID;
        for (const tier of new Set(cm.prices.map((p) => p.tier))) {
            const p = pickEffectivePrice(
                cm.prices.map((pr) => ({
                    tier: pr.tier,
                    effective_from: pr.effective_from,
                    cost_cny_per_1m: pr.cost_cny_per_1m as string | number | null,
                })),
                tier,
                now,
            );
            const c = p ? toNum(p.cost_cny_per_1m) : null;
            if (c != null) costMap.set(JSON.stringify([tNorm, cm.slug, tier]), c);
        }
    }

    // 3) 聚合行 → MarginRow(解析成本价)→ 纯 roll up。
    const rows: MarginRow[] = grouped.map((g) => {
        const tNorm = g.tenant_id ?? PLATFORM_TENANT_ID;
        const cost = costMap.get(JSON.stringify([tNorm, g.model_slug, g.tier]));
        return {
            user_id: g.user_id,
            tenant_id: g.tenant_id,
            model_slug: g.model_slug,
            tier: g.tier,
            matched: g.matched,
            records: g._count._all,
            retailCny: num(g._sum.cost_cny),
            tokens: num(g._sum.input_tokens) + num(g._sum.output_tokens),
            costPricePer1m: cost ?? null,
        };
    });
    const report = computeMarginReport(rows, PLATFORM_TENANT_ID);

    // 4) 客户 email + 租户名 join(展示用)。
    const userIds = report.byCustomer.map((c) => c.user_id);
    const users = userIds.length
        ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, email: true } })
        : [];
    const emailById = new Map(users.map((u) => [u.id, u.email]));
    const byCustomer = report.byCustomer.map((c) => ({ ...c, email: emailById.get(c.user_id) ?? null }));

    const tenantIds = report.byTenant.map((t) => t.tenant_id);
    const tenants = tenantIds.length
        ? await prisma.tenant.findMany({
              where: { id: { in: tenantIds } },
              select: { id: true, slug: true, brand_name: true },
          })
        : [];
    const tenantById = new Map(tenants.map((t) => [t.id, t]));
    const byTenant = report.byTenant.map((t) => ({
        ...t,
        slug: tenantById.get(t.tenant_id)?.slug ?? null,
        name: tenantById.get(t.tenant_id)?.brand_name ?? null,
    }));

    // The report aggregates across tenants by stored tier key. Only attach an
    // unambiguous label when every tenant represented on that row agrees.
    const tierKeys = [...new Set(grouped.map((row) => row.tier))];
    const groups = tierKeys.length
        ? await prisma.channelGroup.findMany({
              where: { ...tenantScope(admin), key: { in: tierKeys } },
              select: { tenant_id: true, key: true, newapi_group: true, display_name: true },
          })
        : [];
    const groupByTenantTier = new Map(
        groups.map((group) => [JSON.stringify([group.tenant_id ?? PLATFORM_TENANT_ID, group.key]), group]),
    );
    const labelsByModel = new Map<string, Set<string>>();
    for (const row of grouped) {
        const key = JSON.stringify([row.model_slug, row.tier]);
        const group = groupByTenantTier.get(JSON.stringify([row.tenant_id ?? PLATFORM_TENANT_ID, row.tier]));
        const labels = labelsByModel.get(key) ?? new Set<string>();
        labels.add(JSON.stringify([group?.newapi_group ?? row.tier, group?.display_name ?? null]));
        labelsByModel.set(key, labels);
    }
    function addGroupLabel<T extends { model_slug: string; tier: string }>(row: T) {
        const labels = labelsByModel.get(JSON.stringify([row.model_slug, row.tier]));
        if (labels?.size !== 1) return row;
        const [groupName, groupDescription] = JSON.parse([...labels][0]) as [string, string | null];
        return groupName === row.tier && groupDescription === null ? row : { ...row, groupName, groupDescription };
    }

    return NextResponse.json({
        period,
        rangeStart: start ? start.toISOString() : null,
        marginYellowThreshold: MARGIN_YELLOW_THRESHOLD,
        summary: report.summary,
        byModel: report.byModel.map(addGroupLabel),
        byCustomer,
        byTenant,
        costMissing: report.costMissing.map(addGroupLabel),
    });
}
