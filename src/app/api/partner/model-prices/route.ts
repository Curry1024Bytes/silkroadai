import { NextRequest, NextResponse } from 'next/server';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { partnerErrorResponse } from '@/lib/partner/errors';
import { isPartnerTenant } from '@/lib/partner/group';
import { listPartnerModelPrices, partnerModelPricesSchema, savePartnerModelPrices } from '@/lib/partner/model-pricing';

async function respond(request: NextRequest, write: boolean) {
    const admin = await resolveAdmin(request, 'staff');
    if (!admin) return unauthorizedResponse(request);
    if (!isPartnerTenant(admin.tenant_id)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    try {
        if (write) {
            const parsed = partnerModelPricesSchema.safeParse(await request.json().catch(() => null));
            if (!parsed.success) return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
            await savePartnerModelPrices(admin.tenant_id, 'retail', parsed.data.prices);
        }
        return NextResponse.json({ prices: await listPartnerModelPrices(admin.tenant_id, 'retail') });
    } catch (error) {
        const { body, status } = partnerErrorResponse(error);
        return NextResponse.json(body, { status });
    }
}

export const GET = (request: NextRequest) => respond(request, false);
export const PUT = (request: NextRequest) => respond(request, true);
