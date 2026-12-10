import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { prisma } from '@/lib/db';
import { loadPartnerAdminPriceComparison } from '@/lib/partner/admin-price-comparison';
import { partnerErrorResponse } from '@/lib/partner/errors';
import { isPartnerTenant } from '@/lib/partner/group';
import {
    listPartnerModelGroupDefaults,
    listPartnerModelPrices,
    listPartnerPurchaseMarkups,
    partnerModelGroupDefaultEditSchema,
    partnerGroupMarkupEditSchema,
    partnerRateEditSchema,
    savePartnerModelPriceChanges,
} from '@/lib/partner/model-pricing';

type Context = { params: Promise<{ id: string }> };

const edits = z.array(partnerRateEditSchema).min(1).max(100);
const groupEdits = z.array(partnerModelGroupDefaultEditSchema).min(1).max(100);
const adminUpdates = z
    .strictObject({
        prices: edits.optional(),
        owner_prices: edits.optional(),
        group_prices: groupEdits.optional(),
        owner_group_prices: groupEdits.optional(),
        group_purchase_markups: z.array(partnerGroupMarkupEditSchema).min(1).max(100).optional(),
    })
    .refine((updates) => {
        const count = Object.values(updates).reduce((total, edits) => total + (edits?.length ?? 0), 0);
        return count > 0 && count <= 100;
    });

async function respond(request: NextRequest, context: Context, write: boolean) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);
    const { id } = await context.params;
    if (!z.string().uuid().safeParse(id).success || !isPartnerTenant(id))
        return NextResponse.json({ error: 'invalid_tenant' }, { status: 400 });
    if (!(await prisma.tenant.findUnique({ where: { id }, select: { id: true } })))
        return NextResponse.json({ error: 'not_found' }, { status: 404 });
    try {
        if (write) {
            const parsed = adminUpdates.safeParse(await request.json().catch(() => null));
            if (!parsed.success) return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
            const { prices, owner_prices, group_prices, owner_group_prices, group_purchase_markups } = parsed.data;
            if (prices?.length || group_prices?.length || group_purchase_markups?.length)
                return NextResponse.json(
                    {
                        error: 'wholesale_template_required',
                        message: '代理拿货价请通过 A/B 等级模板设置。',
                    },
                    { status: 400 },
                );
            await savePartnerModelPriceChanges(id, { owner: owner_prices }, { owner: owner_group_prices });
        }
        const [prices, group_defaults, group_purchase_markups] = await Promise.all([
            listPartnerModelPrices(id, 'wholesale'),
            listPartnerModelGroupDefaults(id),
            listPartnerPurchaseMarkups(id),
        ]);
        const comparison = await loadPartnerAdminPriceComparison(admin, prices).catch((error: unknown) => {
            console.warn('[partner-pricing] 读取采购价和主站售价失败', {
                name: error instanceof Error ? error.name : typeof error,
            });
            return { group_comparisons: [], model_comparisons: [], comparison_unavailable: true };
        });
        return NextResponse.json({ prices, group_defaults, group_purchase_markups, ...comparison });
    } catch (error) {
        const { body, status } = partnerErrorResponse(error);
        return NextResponse.json(body, { status });
    }
}

export const GET = (request: NextRequest, context: Context) => respond(request, context, false);
export const PUT = (request: NextRequest, context: Context) => respond(request, context, true);
