import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentUser } from '@/lib/auth/session';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';

const headers = { 'Cache-Control': 'private, no-store' };
const settingsSchema = z.strictObject({ enabled: z.boolean() });

export async function PATCH(request: NextRequest) {
    const host = request.headers.get('host');
    const origin = request.headers.get('origin');
    if (!host || origin !== 'https://' + host || request.headers.get('sec-fetch-site') === 'cross-site') {
        return NextResponse.json({ error: 'invalid_origin' }, { status: 403, headers });
    }
    const user = await getCurrentUser(request);
    if (!user) return NextResponse.json({ error: 'invalid_credentials' }, { status: 401, headers });
    if (user.role !== 'staff' || user.status !== 'active' || !user.tenant_id || user.tenant_id === PLATFORM_TENANT_ID) {
        return NextResponse.json({ error: 'not_partner_owner' }, { status: 403, headers });
    }
    const parsed = settingsSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'invalid_input' }, { status: 400, headers });
    const result = await prisma.tenant.updateMany({
        where: {
            id: user.tenant_id,
            partner_owner_id: user.id,
            status: 'active',
            toonflow_enabled: true,
        },
        data: { toonflow_customer_enabled: parsed.data.enabled },
    });
    if (result.count !== 1) return NextResponse.json({ error: 'studio_unavailable' }, { status: 403, headers });
    return NextResponse.json(parsed.data, { headers });
}
