import 'server-only';
import { cache } from 'react';
import { headers } from 'next/headers';
import { Prisma, type Tenant } from '@prisma/client';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID, PLATFORM_TENANT_SLUG } from '@/lib/admin/tenant-scope';

/**
 * P6a — 按请求 Host 头解析租户(白标地基)。
 *
 * 无匹配域名或 DB 读取失败时兜底平台主体。同一 Host 匹配多个租户时拒绝解析。
 * 客户侧 header/logo/品牌色/客服联系都从解析出的 Tenant 渲染;平台主体字段已在
 * add_tenant_branding migration 回填为现状值,故平台域渲染不变。
 *
 * 鉴权由调用方处理。
 */

/** DB 完全不可用时的最后兜底(平台主体 in-memory 形态,镜像 migration 回填值)。 */
const PLATFORM_FALLBACK: Tenant = {
    id: PLATFORM_TENANT_ID,
    slug: PLATFORM_TENANT_SLUG,
    brand_name: 'LLmRoute',
    primary_domain: 'llmroute.club',
    status: 'active',
    prepaid_balance_cny: new Prisma.Decimal(0),
    partner_reserved_cny: new Prisma.Decimal(0),
    price_revision: 0,
    partner_price_sync_pending: false,
    partner_owner_id: null,
    partner_wholesale_tier: 'A',
    partner_default_tier_key: null,
    logo_url: null,
    primary_color: '#0e1a2a',
    support_email: 'support@llmroute.club',
    support_wechat: 'LLmRoute',
    domains: [
        'llmroute.club',
        'www.llmroute.club',
        'api.llmroute.club',
        'images.llmroute.club',
        // Keep old hosts resolvable during DNS and client migration.
        'silkroadai.io',
        'www.silkroadai.io',
        'ai.silkroadai.io',
        'api.silkroadai.io',
        'portal.silkroadai.io',
    ],
    signup_enabled: true,
    toonflow_enabled: false,
    toonflow_customer_enabled: true,
    created_at: new Date(0),
    updated_at: new Date(0),
};

/** 平台主体租户(每请求缓存一次)。DB 读失败 → in-memory 兜底,绝不抛。 */
const getPlatformTenant = cache(async (): Promise<Tenant> => {
    try {
        const t = await prisma.tenant.findUnique({ where: { id: PLATFORM_TENANT_ID } });
        return t ?? PLATFORM_FALLBACK;
    } catch {
        return PLATFORM_FALLBACK;
    }
});

/** `example.com:443` / `Example.COM.` → `example.com`。 */
export function normalizeHost(host: string | null | undefined): string {
    if (!host) return '';
    return host
        .split(',')[0] // 多 Host(代理叠加)取第一个
        .split(':')[0] // 剥端口
        .trim()
        .toLowerCase()
        .replace(/\.$/, ''); // 剥 FQDN 尾点
}

const findTenantsByDomain = cache((domain: string) =>
    prisma.tenant.findMany({
        where: { OR: [{ domains: { has: domain } }, { primary_domain: domain }] },
        take: 2,
    }),
);

/**
 * 按 Host 解析租户。匹配 domains 或 primary_domain，无匹配时使用平台主体。
 * 报价等需区分未绑定域名与查询失败的调用方可关闭数据库错误兜底。
 */
export const resolveTenantByHost = cache(async (host: string | null, strict = false): Promise<Tenant> => {
    const domain = normalizeHost(host);
    if (!domain) return getPlatformTenant();
    let matches: Tenant[];
    try {
        matches = await findTenantsByDomain(domain);
    } catch (error) {
        if (strict) throw error;
        return getPlatformTenant();
    }
    if (matches.length > 1) throw new Error(`Ambiguous tenant domain: ${domain}`);
    return matches[0] ?? (await getPlatformTenant());
});

/** 读当前请求的 Host → 解析租户(server 组件/handler 用)。每请求缓存一次。 */
export const getCurrentTenant = cache(async (): Promise<Tenant> => {
    let host: string | null;
    try {
        host = (await headers()).get('host');
    } catch {
        return getPlatformTenant();
    }
    return resolveTenantByHost(host);
});

/** 客户侧渲染只需要这些品牌字段。 */
export interface TenantBrand {
    brand_name: string;
    logo_url: string | null;
    primary_color: string | null;
    support_email: string | null;
    support_wechat: string | null;
}

export function tenantBrand(t: Tenant): TenantBrand {
    return {
        brand_name: t.brand_name,
        logo_url: t.logo_url,
        primary_color: t.primary_color,
        support_email: t.support_email,
        support_wechat: t.support_wechat,
    };
}
