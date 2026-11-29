import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { partnerPageNumber } from '@/lib/partner/customers';
import {
    getPartnerOperatingBalance,
    listPartnerFunding,
    listUnconfirmedPartnerRequests,
} from '@/lib/partner/operating-activity';

export const runtime = 'nodejs';

/** GET /api/partner/wallet — 运营余额、入账历史及此前的提现记录 */
export async function GET(request: NextRequest) {
    const admin = await resolveAdmin(request, 'staff');
    if (!admin) return unauthorizedResponse(request);
    if (!admin.tenant_id || admin.tenant_id === PLATFORM_TENANT_ID) {
        return NextResponse.json({ error: '仅白标代理可访问' }, { status: 403 });
    }

    const { tenant_id: tenantId } = admin;
    const page = partnerPageNumber(request.nextUrl.searchParams.get('page'));
    const unconfirmedPage = partnerPageNumber(request.nextUrl.searchParams.get('unconfirmed_page'));
    const [balance, funding, unconfirmed, withdrawals] = await Promise.all([
        getPartnerOperatingBalance(tenantId),
        listPartnerFunding(tenantId, page, 25),
        listUnconfirmedPartnerRequests(tenantId, unconfirmedPage, 25),
        prisma.partnerWithdrawal.findMany({
            where: { tenant_id: tenantId },
            orderBy: { created_at: 'desc' },
            take: 20,
            select: {
                id: true,
                amount_cny: true,
                status: true,
                admin_note: true,
                created_at: true,
                processed_at: true,
            },
        }),
    ]);
    const { ownerId, active, ...operatingBalance } = balance;
    return NextResponse.json({
        operatingBalance,
        funding,
        unconfirmed,
        withdrawals,
        canFund: active && ownerId === admin.user?.id,
    });
}
