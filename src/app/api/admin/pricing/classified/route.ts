import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { extractClientIP } from '@/lib/auth/extract-ip';
import { loadClassifiedPricing, saveClassifiedPricing } from '@/lib/admin/pricing-classified';
import { pricingPublishErrorResponse } from '@/lib/admin/pricing-publish-lock';

export const runtime = 'nodejs';
export const maxDuration = 200;
const headers = { 'Cache-Control': 'private, no-store' };
const money = z
    .number()
    .finite()
    .positive()
    .max(1_000_000)
    .refine((value) => Number(value.toFixed(8)) === value);
const id = z.string().min(1).max(500);
const expected_state = z.string().min(1).max(200_000);
const edits = z
    .strictObject({
        edits: z
            .array(
                z
                    .strictObject({
                        id,
                        expected_state,
                        purchase: money.nullable().optional(),
                        retail: money.nullable().optional(),
                        convert_to_image: z.literal(true).optional(),
                    })
                    .refine(
                        (edit) => edit.purchase !== undefined || edit.retail !== undefined || edit.convert_to_image,
                    ),
            )
            .max(200)
            .optional(),
        groups: z
            .array(
                z
                    .strictObject({
                        id,
                        expected_state,
                        expected_purchase_rate: money.nullable().optional(),
                        expected_retail_rate: money.nullable().optional(),
                        purchase_rate: money.max(1000).nullable().optional(),
                        retail_rate: money.max(1000).optional(),
                        markup_percent: z
                            .number()
                            .finite()
                            .min(0)
                            .max(1000)
                            .refine((value) => Number(value.toFixed(4)) === value)
                            .nullable()
                            .optional(),
                    })
                    .refine(
                        (edit) =>
                            edit.purchase_rate !== undefined ||
                            edit.retail_rate !== undefined ||
                            edit.markup_percent !== undefined,
                    ),
            )
            .max(30)
            .optional(),
    })
    .refine(
        (value) =>
            (value.edits?.length ?? 0) + (value.groups?.length ?? 0) > 0 &&
            new Set(value.edits?.map((edit) => edit.id)).size === (value.edits?.length ?? 0) &&
            new Set(value.groups?.map((edit) => edit.id)).size === (value.groups?.length ?? 0),
    );

function failure(error: unknown) {
    if (error instanceof z.ZodError)
        return NextResponse.json(
            { error: 'invalid_input', message: error.issues[0]?.message ?? '价格格式无效。' },
            { status: 400, headers },
        );
    const { body, status } = pricingPublishErrorResponse(error);
    return NextResponse.json(body, { status, headers });
}

export async function GET(request: NextRequest) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);
    try {
        return NextResponse.json(await loadClassifiedPricing(admin), { headers });
    } catch (error) {
        return failure(error);
    }
}

export async function POST(request: NextRequest) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);
    try {
        const result = await saveClassifiedPricing(
            { admin, ip: extractClientIP(request), userAgent: request.headers.get('user-agent') },
            edits.parse(await request.json().catch(() => null)),
        );
        return NextResponse.json(result, { headers });
    } catch (error) {
        return failure(error);
    }
}
