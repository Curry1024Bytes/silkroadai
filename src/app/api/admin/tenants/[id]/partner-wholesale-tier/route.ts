import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { partnerErrorResponse } from '@/lib/partner/errors';
import { isPartnerTenant } from '@/lib/partner/group';
import { updatePartnerWholesaleTier } from '@/lib/partner/model-pricing';
import { prisma } from '@/lib/db';

type Context = { params: Promise<{ id: string }> };

const tenantIdSchema = z.string().uuid();
const bodySchema = z.strictObject({ tier: z.enum(['A', 'B']) });

export async function PUT(request: NextRequest, { params }: Context) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);

    const { id } = await params;
    if (!tenantIdSchema.safeParse(id).success || !isPartnerTenant(id))
        return NextResponse.json({ error: 'invalid_tenant' }, { status: 400 });

    const tenant = await prisma.tenant.findUnique({
        where: { id },
        select: {
            id: true,
            partner_owner_id: true,
            partner_wholesale_tier: true,
            partner_price_sync_pending: true,
        },
    });
    if (!tenant) return NextResponse.json({ error: 'not_found' }, { status: 404 });
    if (!tenant.partner_owner_id) return NextResponse.json({ error: 'partner_not_activated' }, { status: 409 });

    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'invalid_input' }, { status: 400 });

    try {
        await updatePartnerWholesaleTier(id, parsed.data.tier);
        const updated = await prisma.tenant.findUniqueOrThrow({
            where: { id },
            select: { partner_wholesale_tier: true, partner_price_sync_pending: true },
        });
        return NextResponse.json({ id, ...updated });
    } catch (error) {
        const { body, status } = partnerErrorResponse(error);
        if (status === 503 && body.error === 'partner_pricing_sync_pending') {
            const current = await prisma.tenant.findUnique({
                where: { id },
                select: { partner_wholesale_tier: true, partner_price_sync_pending: true },
            });
            return NextResponse.json({ ...body, id, ...current }, { status });
        }
        return NextResponse.json(body, { status });
    }
}
