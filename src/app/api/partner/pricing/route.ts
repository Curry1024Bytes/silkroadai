import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';

export const runtime = 'nodejs';

/** Historical partner tier prices. Model price writes use the model-prices endpoint. */
async function listPrices(tenantId: string) {
    const [prices, groups] = await Promise.all([
        prisma.partnerGroupPrice.findMany({ where: { tenant_id: tenantId }, orderBy: { group_key: 'asc' } }),
        prisma.channelGroup.findMany({
            where: { tenant_id: PLATFORM_TENANT_ID, enabled: true },
            select: { key: true, display_name: true },
        }),
    ]);
    const names = new Map(groups.map((group) => [group.key, group.display_name]));
    return prices.map((price) => ({
        group_key: price.group_key,
        display_name: names.get(price.group_key) ?? price.group_key,
        available: names.has(price.group_key),
        wholesale_ratio: Number(price.wholesale_ratio),
        retail_ratio: price.retail_ratio == null ? null : Number(price.retail_ratio),
    }));
}

export async function GET(request: NextRequest) {
    const admin = await resolveAdmin(request, 'staff');
    if (!admin) return unauthorizedResponse(request);
    if (!admin.tenant_id || admin.tenant_id === PLATFORM_TENANT_ID) {
        return NextResponse.json({ error: '仅白标代理可访问' }, { status: 403 });
    }
    return NextResponse.json({ prices: await listPrices(admin.tenant_id) });
}

export async function PUT(request: NextRequest) {
    const admin = await resolveAdmin(request, 'staff');
    if (!admin) return unauthorizedResponse(request);
    if (!admin.tenant_id || admin.tenant_id === PLATFORM_TENANT_ID)
        return NextResponse.json({ error: '仅白标代理可访问' }, { status: 403 });
    return NextResponse.json(
        { error: 'model_pricing_required', message: '请使用模型定价设置零售率。' },
        { status: 410 },
    );
}
