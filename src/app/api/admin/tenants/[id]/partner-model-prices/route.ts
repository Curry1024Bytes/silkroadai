import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { prisma } from '@/lib/db';
import { partnerErrorResponse } from '@/lib/partner/errors';
import { isPartnerTenant } from '@/lib/partner/group';
import {
    listPartnerModelPrices,
    partnerRateEditSchema,
    savePartnerModelPriceChanges,
} from '@/lib/partner/model-pricing';

type Context = { params: Promise<{ id: string }> };

const edits = z.array(partnerRateEditSchema).min(1).max(100);
const adminUpdates = z
    .strictObject({ prices: edits.optional(), owner_prices: edits.optional() })
    .refine(({ prices, owner_prices }) => {
        const count = (prices?.length ?? 0) + (owner_prices?.length ?? 0);
        return count > 0 && count <= 100;
    });

async function respond(request: NextRequest, context: Context, write: boolean) {
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);
    const { id } = await context.params;
    if (!z.string().uuid().safeParse(id).success || !isPartnerTenant(id))
        return NextResponse.json({ error: 'invalid_tenant' }, { status: 400 });
    if (!(await prisma.tenant.findUnique({ where: { id }, select: { id: true } })))
        return NextResponse.json({ error: 'not_found' }, { status: 404 });
    try {
        if (write) {
            const parsed = adminUpdates.safeParse(await request.json().catch(() => null));
            if (!parsed.success) return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
            await savePartnerModelPriceChanges(id, { wholesale: parsed.data.prices, owner: parsed.data.owner_prices });
        }
        return NextResponse.json({ prices: await listPartnerModelPrices(id, 'wholesale') });
    } catch (error) {
        const { body, status } = partnerErrorResponse(error);
        return NextResponse.json(body, { status });
    }
}

export const GET = (request: NextRequest, context: Context) => respond(request, context, false);
export const PUT = (request: NextRequest, context: Context) => respond(request, context, true);
