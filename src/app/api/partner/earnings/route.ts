import { NextRequest, NextResponse } from 'next/server';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { listPartnerActivity, readPartnerActivityFilters } from '@/lib/partner/operating-activity';

export const runtime = 'nodejs';

/** GET /api/partner/earnings — 代理消费流水和筛选区间汇总 */
export async function GET(request: NextRequest) {
    const admin = await resolveAdmin(request, 'staff');
    if (!admin) return unauthorizedResponse(request);
    if (!admin.tenant_id || admin.tenant_id === PLATFORM_TENANT_ID) {
        return NextResponse.json({ error: '仅白标代理可访问' }, { status: 403 });
    }

    const filters = readPartnerActivityFilters(request.nextUrl.searchParams);
    if (!filters) return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
    return NextResponse.json(await listPartnerActivity(admin.tenant_id, filters));
}
