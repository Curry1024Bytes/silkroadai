import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { partnerErrorResponse, PartnerPricingSyncPendingError } from '@/lib/partner/errors';
import { prisma } from '@/lib/db';
import {
    listPartnerWholesaleTemplate,
    partnerModelGroupDefaultEditSchema,
    partnerGroupMarkupEditSchema,
    partnerWholesaleRateEditSchema,
    savePartnerWholesaleTemplate,
} from '@/lib/partner/model-pricing';

type Context = { params: Promise<{ tier: string }> };
type TierResolution = { tier: 'A' | 'B' } | { response: NextResponse };

const tierSchema = z.enum(['A', 'B']);
const edits = z.array(partnerWholesaleRateEditSchema).min(1).max(100);
const groupEdits = z.array(partnerModelGroupDefaultEditSchema).min(1).max(100);
const templateUpdates = z
    .strictObject({
        prices: edits.optional(),
        group_prices: groupEdits.optional(),
        group_purchase_markups: z.array(partnerGroupMarkupEditSchema).min(1).max(100).optional(),
    })
    .refine((updates) => {
        const count = Object.values(updates).reduce((total, rows) => total + (rows?.length ?? 0), 0);
        return count > 0 && count <= 100;
    });

async function resolveTier(request: NextRequest, context: Context): Promise<TierResolution> {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return { response: unauthorizedResponse(request) };
    const parsedTier = tierSchema.safeParse((await context.params).tier);
    if (!parsedTier.success) return { response: NextResponse.json({ error: 'invalid_tier' }, { status: 400 }) };
    return { tier: parsedTier.data };
}

async function templateResponse(tier: 'A' | 'B') {
    const [template, pending] = await Promise.all([
        listPartnerWholesaleTemplate(tier),
        prisma.tenant.count({
            where: {
                partner_owner_id: { not: null },
                partner_wholesale_tier: tier,
                partner_price_sync_pending: true,
            },
        }),
    ]);
    return { ...template, pending_tenant_count: pending };
}

export async function GET(request: NextRequest, context: Context) {
    const resolved = await resolveTier(request, context);
    if ('response' in resolved) return resolved.response;
    try {
        return NextResponse.json(await templateResponse(resolved.tier));
    } catch (error) {
        const { body, status } = partnerErrorResponse(error);
        return NextResponse.json(body, { status });
    }
}

export async function PUT(request: NextRequest, context: Context) {
    const resolved = await resolveTier(request, context);
    if ('response' in resolved) return resolved.response;
    const parsed = templateUpdates.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
    try {
        await savePartnerWholesaleTemplate(
            resolved.tier,
            parsed.data.prices,
            parsed.data.group_prices,
            parsed.data.group_purchase_markups,
        );
        return NextResponse.json(await templateResponse(resolved.tier));
    } catch (error) {
        const { body, status } = partnerErrorResponse(error);
        if (error instanceof PartnerPricingSyncPendingError) {
            return NextResponse.json({ ...body, ...(await templateResponse(resolved.tier)) }, { status });
        }
        return NextResponse.json(body, { status });
    }
}
