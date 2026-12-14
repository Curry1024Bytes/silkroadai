import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { prisma } from '@/lib/db';
import { isPartnerTenant } from '@/lib/partner/group';
import { listCustomerTierGroups, loadCustomerTierOptions, resolveCustomerDefaultTierGroup } from '@/lib/partner/tiers';

const updateSchema = z.strictObject({
    tier_key: z.string().trim().min(1).max(50).nullable(),
});

function settingsResponse(groups: Awaited<ReturnType<typeof listCustomerTierGroups>>, configuredKey: string | null) {
    return NextResponse.json({
        default_tier_key: configuredKey,
        automatic_tier_key: resolveCustomerDefaultTierGroup(groups, null)?.key ?? null,
        default_tier_available: configuredKey == null || groups.some((group) => group.key === configuredKey),
        tiers: groups.map(({ key, display_name, description, newapi_group }) => ({
            key,
            display_name,
            description,
            newapi_group,
        })),
    });
}

async function respond(request: NextRequest, write: boolean) {
    const admin = await resolveAdmin(request, 'staff');
    if (!admin) return unauthorizedResponse(request);
    const tenantId = admin.tenant_id;
    if (!isPartnerTenant(tenantId)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });

    try {
        if (!write) {
            // Even when the operator is the owner, only show customer-facing retail groups.
            const { groups, configuredKey } = await loadCustomerTierOptions(tenantId);
            return settingsResponse(groups, configuredKey);
        }
        const parsed = updateSchema.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
        const key = parsed.data.tier_key;
        const groups = await listCustomerTierGroups(tenantId);
        if (key !== null && !groups.some((group) => group.key === key)) {
            return NextResponse.json({ error: 'tier_not_sellable' }, { status: 400 });
        }
        await prisma.tenant.update({
            where: { id: tenantId },
            data: { partner_default_tier_key: key },
            select: { id: true },
        });
        return settingsResponse(groups, key);
    } catch (error) {
        console.error('[partner/default-tier] failed to load or save default tier', error);
        return NextResponse.json({ error: 'tiers_unavailable' }, { status: 503 });
    }
}

export const GET = (request: NextRequest) => respond(request, false);
export const PUT = (request: NextRequest) => respond(request, true);
