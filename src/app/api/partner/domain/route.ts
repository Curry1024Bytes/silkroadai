import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import dns from 'dns/promises';
import { randomBytes } from 'crypto';
import { prisma } from '@/lib/db';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { checkPartnerDomain } from '@/lib/partner/onboarding';
import { findOtherTenantUsingDomains, withTenantDomainWrite } from '@/lib/tenant/domain-write';
import { normalizeHost } from '@/lib/tenant/resolve';

export const runtime = 'nodejs';

/**
 * /api/partner/domain — 代理绑定自有域名。
 *
 * 归属验证用 TXT 记录（`_llmroute-verify.<域名>` = 平台随机 token），CNAME 指向平台只作为
 * 访问链路提示：多数代理会把域名放在 Cloudflare 代理后面，这时 CNAME 查不到。
 * 只有 TXT 验证通过才写进租户域名列表生效；换域名时旧主域名从列表移除。
 */

/** CNAME 目标：代理用户在 DNS 服务商配置 CNAME 时填写的目标 */
const CNAME_TARGET = process.env.PARTNER_CNAME_TARGET ?? 'custom.llmroute.club';
const TXT_PREFIX = '_llmroute-verify';
const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

function isPlatformDomain(domain: string, platform: { primary_domain: string | null; domains: string[] } | null) {
    const reserved = [
        ...(platform?.domains ?? []),
        platform?.primary_domain,
        CNAME_TARGET,
        process.env.BRAND_COOKIE_DOMAIN,
    ];
    return reserved.some((value) => {
        const host = normalizeHost(value).replace(/^\./, '');
        return host && (domain === host || domain.endsWith(`.${host}`));
    });
}

const setDomainSchema = z.object({
    domain: z.string().min(4).max(253),
});
const checkHttpsSchema = z.strictObject({ action: z.literal('check_https') });

type TxtStatus = 'missing' | 'mismatch' | 'lookup_error' | 'matched';

async function partnerTenant(request: NextRequest) {
    const admin = await resolveAdmin(request, 'staff');
    if (!admin) return { error: unauthorizedResponse(request) };
    if (!admin.tenant_id || admin.tenant_id === PLATFORM_TENANT_ID) {
        return { error: NextResponse.json({ error: '仅白标代理可访问' }, { status: 403 }) };
    }
    return { tenantId: admin.tenant_id };
}

function txtName(domain: string): string {
    return `${TXT_PREFIX}.${domain}`;
}

function instructions(claim: { domain: string; token: string } | null, cnameTarget: string) {
    if (!claim) return null;
    return {
        domain: claim.domain,
        txt: { host: txtName(claim.domain), type: 'TXT', value: claim.token, ttl: 600 },
        cname: { host: claim.domain, type: 'CNAME', value: cnameTarget, ttl: 600 },
    };
}

export async function GET(request: NextRequest) {
    const auth = await partnerTenant(request);
    if (auth.error) return auth.error;
    const tenantId = auth.tenantId!;

    const [tenant, claim] = await Promise.all([
        prisma.tenant.findUnique({ where: { id: tenantId }, select: { primary_domain: true, domains: true } }),
        prisma.partnerDomainClaim.findUnique({ where: { tenant_id: tenantId } }),
    ]);
    if (!tenant) return NextResponse.json({ error: '租户不存在' }, { status: 404 });

    return NextResponse.json({
        primary_domain: tenant.primary_domain,
        domains: tenant.domains,
        cname_target: CNAME_TARGET,
        pending: instructions(claim?.domain === normalizeHost(tenant.primary_domain) ? null : claim, CNAME_TARGET),
    });
}

export async function POST(request: NextRequest) {
    const auth = await partnerTenant(request);
    if (auth.error) return auth.error;
    const tenantId = auth.tenantId!;

    let body: unknown;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
    }

    if (typeof body === 'object' && body !== null && (body as Record<string, unknown>).action === 'check_https') {
        if (!checkHttpsSchema.safeParse(body).success)
            return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
        const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { primary_domain: true } });
        if (!tenant) return NextResponse.json({ error: 'tenant_missing', message: '租户不存在' }, { status: 404 });
        const domain = tenant.primary_domain;
        const httpsReady = domain ? await checkPartnerDomain(domain, tenantId) : false;
        return NextResponse.json({ domain, https_ready: httpsReady });
    }

    // POST { action: 'verify' } — 按待验证的域名核对 TXT（归属）与 CNAME（访问链路）
    if (typeof body === 'object' && body !== null && (body as Record<string, unknown>).action === 'verify') {
        const claim = await prisma.partnerDomainClaim.findUnique({ where: { tenant_id: tenantId } });
        if (!claim)
            return NextResponse.json({ error: 'no_pending_domain', message: '没有待验证的域名' }, { status: 400 });

        let txtRecords: string[] = [];
        let cnameRecords: string[] = [];
        let txtStatus: TxtStatus;
        try {
            const records = await dns.resolveTxt(txtName(claim.domain));
            txtRecords = records.map((parts) => parts.join(''));
            if (txtRecords.some((value) => value.trim() === claim.token)) txtStatus = 'matched';
            else txtStatus = txtRecords.length ? 'mismatch' : 'missing';
        } catch (err) {
            const code = (err as NodeJS.ErrnoException | null)?.code;
            txtStatus = code === 'ENODATA' || code === 'ENOTFOUND' ? 'missing' : 'lookup_error';
        }
        try {
            cnameRecords = await dns.resolveCname(claim.domain);
        } catch {
            cnameRecords = [];
        }
        const txtOk = txtStatus === 'matched';
        const cnameOk = cnameRecords.some((value) => normalizeHost(value) === normalizeHost(CNAME_TARGET));
        const dnsResult = {
            txt_ok: txtOk,
            txt_status: txtStatus,
            cname_ok: cnameOk,
            txt_records: txtRecords,
            cname_records: cnameRecords,
            cname_target: CNAME_TARGET,
        };

        const result = await withTenantDomainWrite(async (tx) => {
            const pending = await tx.partnerDomainClaim.findUnique({ where: { tenant_id: tenantId } });
            if (pending?.domain !== claim.domain || pending.token !== claim.token) return { error: 'claim_changed' };
            if (await findOtherTenantUsingDomains(tx, [claim.domain], tenantId)) return { error: 'domain_taken' };
            const platform = await tx.tenant.findUnique({
                where: { id: PLATFORM_TENANT_ID },
                select: { primary_domain: true, domains: true },
            });
            if (isPlatformDomain(claim.domain, platform)) return { error: 'domain_taken' };
            const current = await tx.tenant.findUnique({
                where: { id: tenantId },
                select: { primary_domain: true, domains: true },
            });
            if (!current) return { error: 'tenant_missing' };
            if (normalizeHost(current.primary_domain) === claim.domain) {
                // A historical redundant claim can be removed without changing a bound domain.
                await tx.partnerDomainClaim.delete({ where: { tenant_id: tenantId } });
                return { tenant: current, alreadyBound: true };
            }
            if (!txtOk) return { error: 'txt_failed' };
            const oldPrimary = current.primary_domain;
            const domains = current.domains.filter((domain) => domain !== claim.domain && domain !== oldPrimary);
            domains.push(claim.domain);
            const tenant = await tx.tenant.update({
                where: { id: tenantId },
                data: { primary_domain: claim.domain, domains },
                select: { primary_domain: true, domains: true },
            });
            await tx.partnerDomainClaim.delete({ where: { tenant_id: tenantId } });
            return { tenant };
        });

        if (!result.tenant) {
            if (result.error === 'txt_failed') return NextResponse.json({ verified: false, ...dnsResult });
            if (result.error === 'tenant_missing') {
                return NextResponse.json({ error: result.error, message: '租户不存在' }, { status: 404 });
            }
            const message =
                result.error === 'claim_changed' ? '待验证的域名或记录已变更，请刷新后重试' : '该域名已被其他站点使用';
            return NextResponse.json({ error: result.error, message }, { status: 409 });
        }
        const updated = result.tenant;
        return NextResponse.json({
            verified: txtOk,
            ...dnsResult,
            ...(result.alreadyBound ? { already_bound: true } : {}),
            primary_domain: updated.primary_domain,
            domains: updated.domains,
            pending: null,
        });
    }

    // POST { domain } — 生成待验证的域名与 TXT token（不生效）
    const parsed = setDomainSchema.safeParse(body);
    if (!parsed.success) {
        return NextResponse.json(
            { error: 'invalid_input', issues: parsed.error.flatten().fieldErrors },
            { status: 400 },
        );
    }
    const normalized = normalizeHost(parsed.data.domain);
    if (!DOMAIN_RE.test(normalized)) {
        return NextResponse.json({ error: 'invalid_domain', message: '域名格式无效' }, { status: 400 });
    }

    const result = await withTenantDomainWrite(async (tx) => {
        if (await findOtherTenantUsingDomains(tx, [normalized], tenantId)) return { error: 'domain_taken' };
        const platform = await tx.tenant.findUnique({
            where: { id: PLATFORM_TENANT_ID },
            select: { primary_domain: true, domains: true },
        });
        if (isPlatformDomain(normalized, platform)) return { error: 'domain_taken' };
        const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { primary_domain: true } });
        if (!tenant) return { error: 'tenant_missing' };
        const existing = await tx.partnerDomainClaim.findUnique({ where: { tenant_id: tenantId } });
        if (normalizeHost(tenant.primary_domain) === normalized) {
            if (existing?.domain === normalized) {
                await tx.partnerDomainClaim.delete({ where: { tenant_id: tenantId } });
                return { claim: null, alreadyBound: true };
            }
            return { claim: existing, alreadyBound: true };
        }
        const claimedByOther = await tx.partnerDomainClaim.findFirst({
            where: { domain: normalized, tenant_id: { not: tenantId } },
            select: { tenant_id: true },
        });
        if (claimedByOther) return { error: 'domain_taken' };
        if (existing?.domain === normalized) return { claim: existing, alreadyBound: false };

        const token = randomBytes(16).toString('hex');
        const claim = await tx.partnerDomainClaim.upsert({
            where: { tenant_id: tenantId },
            create: { tenant_id: tenantId, domain: normalized, token },
            update: { domain: normalized, token, created_at: new Date() },
            select: { domain: true, token: true },
        });
        return { claim, alreadyBound: false };
    });
    if (result.error === 'tenant_missing') {
        return NextResponse.json({ error: result.error, message: '租户不存在' }, { status: 404 });
    }
    if (result.error) {
        return NextResponse.json({ error: 'domain_taken', message: '该域名已被其他站点使用' }, { status: 409 });
    }

    return NextResponse.json({
        pending: instructions(result.claim ?? null, CNAME_TARGET),
        cname_target: CNAME_TARGET,
        already_bound: result.alreadyBound,
    });
}
