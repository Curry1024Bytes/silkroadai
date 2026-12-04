import { Prisma } from '@prisma/client';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import {
    adjustPartnerOperatingBalance,
    PartnerOperatingBalanceError,
    readPartnerOperatingBalanceAdjustments,
} from '@/lib/partner/operating-balance-adjustment';

export const runtime = 'nodejs';

const adjustmentSchema = z.strictObject({
    direction: z.enum(['credit', 'debit']),
    amount_cny: z
        .string()
        .trim()
        .regex(/^(?:0|[1-9]\d{0,15})(?:\.\d{1,8})?$/)
        .transform((amount) => new Prisma.Decimal(amount))
        .refine((amount) => amount.gt(0)),
    reason: z.string().trim().min(1).max(200),
    request_id: z.uuid(),
});
const noStore = { 'Cache-Control': 'no-store' };

function failure(error: unknown) {
    if (error instanceof PartnerOperatingBalanceError) {
        return NextResponse.json({ error: error.code, message: error.message }, { status: error.status });
    }
    console.error('[partner-operating-balance] request failed', error);
    return NextResponse.json({ error: 'internal_error', message: '操作失败，请稍后重试。' }, { status: 500 });
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);
    const { id } = await params;
    if (!z.guid().safeParse(id).success) return NextResponse.json({ error: 'not_found' }, { status: 404 });
    try {
        const balance = await readPartnerOperatingBalanceAdjustments(id);
        return NextResponse.json(balance, { headers: noStore });
    } catch (error) {
        return failure(error);
    }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const fetchSite = request.headers.get('sec-fetch-site');
    const origin = request.headers.get('origin');
    const host = request.headers.get('host') ?? request.nextUrl.host;
    if (
        (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') ||
        (origin && (!URL.canParse(origin) || new URL(origin).host !== host))
    ) {
        return unauthorizedResponse(request);
    }
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);
    const { id } = await params;
    if (!z.guid().safeParse(id).success) return NextResponse.json({ error: 'not_found' }, { status: 404 });

    const parsed = adjustmentSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
        return NextResponse.json({ error: 'invalid_input', message: '请填写有效的金额和调整原因。' }, { status: 400 });
    }
    const { direction, amount_cny, reason, request_id } = parsed.data;
    try {
        const balance = await adjustPartnerOperatingBalance({
            tenantId: id,
            requestId: request_id,
            direction,
            amountCny: amount_cny,
            reason,
            operator: admin.user ? `admin:${admin.user.id}` : 'admin:break-glass',
        });
        return NextResponse.json(balance, { headers: noStore });
    } catch (error) {
        return failure(error);
    }
}
