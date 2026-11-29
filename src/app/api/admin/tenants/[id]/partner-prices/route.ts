import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { partnerUserGroup } from '@/lib/partner/group';

export const runtime = 'nodejs';

/** Historical wholesale and retail tier prices for operator reference. */
async function loadPartnerTenant(id: string): Promise<NextResponse | null> {
    if (id === PLATFORM_TENANT_ID) {
        return NextResponse.json({ error: 'platform_tenant', message: '平台主体无需设批发率' }, { status: 400 });
    }
    const tenant = await prisma.tenant.findUnique({ where: { id }, select: { id: true } });
    if (!tenant) return NextResponse.json({ error: 'not_found', message: '租户不存在' }, { status: 404 });
    return null;
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);
    const { id } = await params;
    const invalid = await loadPartnerTenant(id);
    if (invalid) return invalid;

    const [prices, channelGroups] = await Promise.all([
        prisma.partnerGroupPrice.findMany({ where: { tenant_id: id }, orderBy: { group_key: 'asc' } }),
        prisma.channelGroup.findMany({
            where: { tenant_id: PLATFORM_TENANT_ID, enabled: true },
            orderBy: { tier_level: 'asc' },
            select: { key: true, display_name: true, newapi_group: true, purchase_rate: true },
        }),
    ]);

    return NextResponse.json({
        partner_group: partnerUserGroup(id),
        prices: prices.map((price) => ({
            group_key: price.group_key,
            wholesale_ratio: Number(price.wholesale_ratio),
            retail_ratio: price.retail_ratio == null ? null : Number(price.retail_ratio),
            updated_at: price.updated_at,
        })),
        channelGroups: channelGroups.map((group) => ({
            key: group.key,
            display_name: group.display_name,
            newapi_group: group.newapi_group,
            purchase_rate: group.purchase_rate == null ? null : Number(group.purchase_rate),
        })),
    });
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);
    const { id } = await params;
    const invalid = await loadPartnerTenant(id);
    if (invalid) return invalid;
    return NextResponse.json(
        { error: 'model_pricing_required', message: '请使用模型定价设置批发率。' },
        { status: 410 },
    );
}

export const DELETE = POST;
