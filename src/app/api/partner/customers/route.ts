import { NextRequest, NextResponse } from 'next/server';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { getPartnerCustomerRecharges, listPartnerCustomers, partnerPageNumber } from '@/lib/partner/customers';

export const runtime = 'nodejs';

/** GET /api/partner/customers — 该代理租户下的客户列表（分页） */
export async function GET(request: NextRequest) {
    const admin = await resolveAdmin(request, 'staff');
    if (!admin) return unauthorizedResponse(request);
    if (!admin.tenant_id || admin.tenant_id === PLATFORM_TENANT_ID) {
        return NextResponse.json({ error: '仅白标代理可访问' }, { status: 403 });
    }

    const { searchParams } = new URL(request.url);
    const page = partnerPageNumber(searchParams.get('page'));
    const pageSize = Math.min(50, partnerPageNumber(searchParams.get('page_size') ?? '20'));
    const customerId = searchParams.get('customer');
    if (customerId) {
        const details = await getPartnerCustomerRecharges(admin.tenant_id, customerId, page, pageSize);
        if (!details) return NextResponse.json({ error: '客户不存在' }, { status: 404 });
        return NextResponse.json(details);
    }
    return NextResponse.json(await listPartnerCustomers(admin.tenant_id, page, pageSize));
}
