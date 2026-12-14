import dns from 'node:dns/promises';
import { randomBytes } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { prisma } from '@/lib/db';
import { checkPartnerDomain } from '@/lib/partner/onboarding';
import { apiOrigin, DAY, GRACE } from '@/lib/partner/api-domain';
import { CNAME_TARGET, DOMAIN_RE, isPlatformDomain } from '@/lib/tenant/domain-settings';
import { withTenantDomainWrite } from '@/lib/tenant/domain-write';

const fail = (error: string, status = 409) => NextResponse.json({ error }, { status });
const schema = z.strictObject({
    action: z.enum(['claim', 'verify', 'activate', 'cancel']),
    domain: z.string().trim().toLowerCase().regex(DOMAIN_RE),
});

async function authorize(req: NextRequest) {
    const admin = await resolveAdmin(req, 'staff');
    if (!admin?.tenant_id || admin.tenant_id === PLATFORM_TENANT_ID) return null;
    const tenant = await prisma.tenant.findUnique({
        where: { id: admin.tenant_id },
        select: { id: true, status: true, partner_owner_id: true },
    });
    return tenant?.status === 'active' && admin.user?.status === 'active' && tenant.partner_owner_id === admin.user.id
        ? { tenant_id: tenant.id, owner: admin.user.id }
        : null;
}

export async function GET(request: NextRequest) {
    const auth = await authorize(request);
    if (!auth) return fail('forbidden', 403);
    const { tenant_id } = auth;
    const [rows, claim] = await Promise.all([
        prisma.partnerApiDomain.findMany({ where: { tenant_id } }),
        prisma.partnerApiClaim.findUnique({ where: { tenant_id } }),
    ]);
    const active = rows.find((r) => r.state === 'active');
    const retiring = rows.find((r) => r.state === 'retiring' && r.valid_until && r.valid_until > new Date());
    const verified = rows.find((r) => r.state === 'verified' && r.valid_until && r.valid_until > new Date());
    return NextResponse.json(
        {
            origin: apiOrigin(active?.domain),
            cname: CNAME_TARGET,
            previous: retiring
                ? { origin: apiOrigin(retiring.domain), until: retiring.valid_until }
                : active?.valid_until && active.valid_until > new Date()
                  ? { origin: apiOrigin(), until: active.valid_until }
                  : null,
            pending: claim
                ? { domain: claim.domain, txt: claim.token, verified: verified?.domain === claim.domain }
                : null,
        },
        { headers: { 'Cache-Control': 'private, no-store' } },
    );
}

export async function POST(request: NextRequest) {
    const auth = await authorize(request);
    if (!auth) return fail('forbidden', 403);
    const { tenant_id } = auth;
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return fail('invalid_domain', 400);
    const { action, domain } = parsed.data;
    const before = await prisma.partnerApiClaim.findUnique({ where: { tenant_id } });
    if (action !== 'claim' && before?.domain !== domain) return fail('changed');
    if (action === 'verify' || action === 'activate') {
        if (!before || before.created_at.getTime() + 7 * DAY <= Date.now()) return fail('expired');
        const records = await dns.resolveTxt(`_llmroute-verify.${domain}`).catch(() => []);
        if (!records.some((parts) => parts.join('').trim() === before.token)) return fail('txt_pending');
        if (action === 'activate') {
            const verified = await prisma.partnerApiDomain.findFirst({
                where: { tenant_id, domain, state: 'verified', valid_until: { gt: new Date() } },
            });
            if (!verified || !(await checkPartnerDomain(domain, tenant_id, true))) return fail('https_pending');
        }
    }
    return withTenantDomainWrite(async (tx) => {
        // DNS and HTTPS checks run without a transaction. Recheck ownership under a row lock.
        const tenants = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM tenants WHERE id=${tenant_id}::uuid
            AND status='active' AND partner_owner_id=${auth.owner}::uuid FOR UPDATE`;
        if (!tenants.length) return fail('forbidden', 403);
        const current = await tx.partnerApiClaim.findUnique({ where: { tenant_id } });
        if (before?.token !== current?.token) return fail('changed');
        const now = new Date();
        const pending = { tenant_id, state: 'verified' };
        if (action === 'cancel') {
            await tx.partnerApiDomain.deleteMany({ where: pending });
            await tx.partnerApiClaim.delete({ where: { tenant_id } });
            return NextResponse.json({ ok: true });
        }
        if (action !== 'claim' && (!current || current.created_at.getTime() + GRACE <= now.getTime()))
            return fail('expired');
        // active.valid_until is the shared-host cutoff, not the lifetime of the binding.
        await tx.partnerApiDomain.deleteMany({
            where: {
                state: { in: ['verified', 'retiring'] },
                valid_until: { lte: now },
                OR: [{ domain }, { tenant_id }],
            },
        });
        const platform = await tx.tenant.findUnique({
            where: { id: PLATFORM_TENANT_ID },
            select: { primary_domain: true, domains: true },
        });
        if (
            !platform ||
            isPlatformDomain(domain, platform) ||
            (await tx.tenant.findFirst({
                where: { OR: [{ primary_domain: domain }, { domains: { has: domain } }] },
                select: { id: true },
            }))
        )
            return fail('taken');
        const old = await tx.partnerApiDomain.findUnique({ where: { domain } });
        if (old && (old.tenant_id !== tenant_id || old.state !== 'verified')) return fail('taken');
        if (action === 'claim') {
            if (current?.domain === domain && current.created_at.getTime() + 7 * DAY > now.getTime())
                return NextResponse.json({ ok: true });
            if (current && current.created_at.getTime() + 7 * DAY > now.getTime()) return fail('changed');
            if (current) {
                await tx.partnerApiDomain.deleteMany({ where: pending });
                await tx.partnerApiClaim.delete({ where: { tenant_id } });
            }
            await tx.partnerApiClaim.create({ data: { tenant_id, domain, token: randomBytes(24).toString('hex') } });
        } else if (action === 'verify') {
            const data = {
                ...pending,
                valid_until: new Date(Math.min(now.getTime() + DAY, current!.created_at.getTime() + GRACE)),
            };
            await tx.partnerApiDomain.upsert({ where: { domain }, create: { domain, ...data }, update: data });
        } else {
            if (!old?.valid_until || old.valid_until <= now) return fail('https_pending');
            const active = await tx.partnerApiDomain.findUnique({
                where: { tenant_id_state: { tenant_id, state: 'active' } },
            });
            if (
                await tx.partnerApiDomain.findFirst({
                    where: { tenant_id, state: 'retiring', valid_until: { gt: now } },
                })
            )
                return fail('grace');
            const until = new Date(now.getTime() + GRACE);
            if (active)
                await tx.partnerApiDomain.update({
                    where: { domain: active.domain },
                    data: { state: 'retiring', valid_until: until },
                });
            await tx.partnerApiDomain.update({
                where: { domain },
                data: { state: 'active', valid_until: active ? active.valid_until : until },
            });
            await tx.partnerApiClaim.delete({ where: { tenant_id } });
        }
        return NextResponse.json({ ok: true });
    });
}
