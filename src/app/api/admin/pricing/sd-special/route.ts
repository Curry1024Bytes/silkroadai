import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { PricingPublishError, pricingPublishErrorResponse } from '@/lib/admin/pricing-publish-lock';
import { loadSdSpecialPrices, saveSdSpecialPrices } from '@/lib/admin/sd-special-pricing';
import { SdSpecialRetailError } from '@/lib/admin/sd-special-retail';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { extractClientIP } from '@/lib/auth/extract-ip';

export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'private, no-store' };
const price = z.number().finite().positive().max(1_000_000);
const edit = z
    .strictObject({
        sku: z.string().min(1).max(180),
        purchase: price.optional(),
        retail: price.optional(),
        costRevision: z.number().int().positive().max(2_147_483_646).nullable(),
        version: z.string().min(1).max(2048).nullable(),
    })
    .refine((value) => value.purchase !== undefined || value.retail !== undefined);

function failure(error: unknown) {
    if (error instanceof SdSpecialRetailError)
        return NextResponse.json({ error: error.code, message: error.message }, { status: error.status, headers });
    if (error instanceof z.ZodError) error = new PricingPublishError('invalid_input', '请填写有效的每秒价格。', 400);
    const { body, status } = pricingPublishErrorResponse(error);
    if (status >= 500 && !(error instanceof PricingPublishError))
        console.warn('[sd-special-pricing] pricing request failed', { name: (error as Error)?.name });
    return NextResponse.json(body, { status, headers });
}

export async function GET(request: NextRequest) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);
    try {
        return NextResponse.json({ rows: await loadSdSpecialPrices(admin) }, { headers });
    } catch (error) {
        return failure(error);
    }
}

export async function PUT(request: NextRequest) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);
    try {
        const input = edit.parse(await request.json().catch(() => null));
        const row = await saveSdSpecialPrices(admin, input, {
            ip: extractClientIP(request),
            userAgent: request.headers.get('user-agent'),
        });
        return NextResponse.json({ row }, { headers });
    } catch (error) {
        return failure(error);
    }
}
