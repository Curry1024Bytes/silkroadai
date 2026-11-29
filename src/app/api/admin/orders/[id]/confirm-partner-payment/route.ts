import { Prisma } from '@prisma/client';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { confirmPartnerFunding } from '@/lib/order/partner-funding';
import { PARTNER_ACTIVATION_AMOUNT } from '@/lib/order/partner-types';
import { handleApiError } from '@/lib/utils/api';

const confirmationSchema = z.object({
    received_amount: z.literal(PARTNER_ACTIVATION_AMOUNT),
    reference: z.string().trim().min(1).max(120),
});

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);

    const data = confirmationSchema.safeParse(await request.json().catch(() => null));
    if (!data.success) {
        return NextResponse.json({ error: '请核对收到 ¥2,000 并填写收款凭证编号' }, { status: 400 });
    }
    try {
        const { id } = await params;
        await confirmPartnerFunding({
            orderId: id,
            paidAmount: new Prisma.Decimal(data.data.received_amount),
            tradeNo: data.data.reference,
            operator: admin.user ? `admin:${admin.user.id}` : 'admin:break-glass',
            offline: true,
        });
        return NextResponse.json({ success: true });
    } catch (error) {
        return handleApiError(error, '确认线下代理开通款失败', request);
    }
}
