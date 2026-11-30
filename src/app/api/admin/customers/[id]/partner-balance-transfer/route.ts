import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { partnerErrorResponse } from '@/lib/partner/errors';
import { transferPartnerOwnerBalance } from '@/lib/partner/owner-balance-transfer';

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const fetchSite = request.headers.get('sec-fetch-site');
    const origin = request.headers.get('origin');
    const host = request.headers.get('host') ?? request.nextUrl.host;
    if (
        (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') ||
        (origin && (!URL.canParse(origin) || new URL(origin).host !== host))
    )
        return unauthorizedResponse(request);

    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);
    const { id } = await params;
    if (!z.guid().safeParse(id).success) return NextResponse.json({ error: '客户不存在' }, { status: 404 });

    try {
        const transfer = await transferPartnerOwnerBalance(
            id,
            admin.user ? `admin:${admin.user.id}` : 'admin:break-glass',
        );
        return NextResponse.json({
            status: transfer.status,
            amountCny: transfer.amount_cny.toString(),
            operatingBalanceAfterCny: transfer.operating_balance_after_cny?.toString() ?? null,
        });
    } catch (error) {
        const { body, status } = partnerErrorResponse(error);
        return NextResponse.json(body, { status });
    }
}
