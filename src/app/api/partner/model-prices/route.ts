import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { partnerErrorResponse } from '@/lib/partner/errors';
import { isPartnerTenant } from '@/lib/partner/group';
import {
    listPartnerModelGroupDefaults,
    listPartnerModelPrices,
    listPartnerRetailMarkups,
    partnerGroupMarkupEditSchema,
    partnerModelGroupDefaultEditSchema,
    partnerModelPricesSchema,
    savePartnerModelPriceChanges,
} from '@/lib/partner/model-pricing';

const updates = z
    .strictObject({
        prices: partnerModelPricesSchema.shape.prices.optional(),
        group_prices: z.array(partnerModelGroupDefaultEditSchema).min(1).max(100).optional(),
        group_retail_markups: z.array(partnerGroupMarkupEditSchema).min(1).max(100).optional(),
    })
    .refine(({ prices, group_prices, group_retail_markups }) => {
        const count = (prices?.length ?? 0) + (group_prices?.length ?? 0) + (group_retail_markups?.length ?? 0);
        return count > 0 && count <= 100;
    });

async function respond(request: NextRequest, write: boolean) {
    const admin = await resolveAdmin(request, 'staff');
    if (!admin) return unauthorizedResponse(request);
    if (!isPartnerTenant(admin.tenant_id)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    try {
        if (write) {
            const parsed = updates.safeParse(await request.json().catch(() => null));
            if (!parsed.success) return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
            await savePartnerModelPriceChanges(
                admin.tenant_id,
                { retail: parsed.data.prices },
                { retail: parsed.data.group_prices },
                undefined,
                parsed.data.group_retail_markups,
            );
        }
        const [prices, defaults, group_retail_markups] = await Promise.all([
            listPartnerModelPrices(admin.tenant_id, 'retail'),
            listPartnerModelGroupDefaults(admin.tenant_id, 'retail'),
            listPartnerRetailMarkups(admin.tenant_id),
        ]);
        const groupsWithWholesale = new Set(
            prices
                .filter(
                    (model) =>
                        model.supports_group_default &&
                        model.cells.some((cell) => cell.effective_wholesale_ratio != null),
                )
                .map((model) => model.group_key),
        );
        const group_defaults = defaults.filter(
            (group) =>
                group.wholesale_ratio !== null ||
                group.retail_ratio !== null ||
                group.owner_ratio !== null ||
                groupsWithWholesale.has(group.group_key),
        );
        return NextResponse.json({ prices, group_defaults, group_retail_markups });
    } catch (error) {
        const { body, status } = partnerErrorResponse(error);
        return NextResponse.json(body, { status });
    }
}

export const GET = (request: NextRequest) => respond(request, false);
export const PUT = (request: NextRequest) => respond(request, true);
