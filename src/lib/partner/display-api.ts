import 'server-only';
import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getPricingViewer } from './display-pricing';
import { customerApiOrigin } from './api-domain';
import { isPartnerTenant } from './group';

/** Match the catalog, including authenticated partner customers on the platform site. */
async function viewerTenant() {
    const { tenantId } = await getPricingViewer(
        new NextRequest('http://internal/display', { headers: await headers() }),
    );
    return tenantId;
}
export async function currentApiOrigin() {
    return customerApiOrigin(await viewerTenant());
}
export async function docsDisplay() {
    const id = await viewerTenant();
    const origin = await customerApiOrigin(id);
    if (!isPartnerTenant(id)) return { origin };
    const brand = await prisma.tenant.findUniqueOrThrow({
        where: { id },
        select: { brand_name: true, support_email: true, support_wechat: true },
    });
    return { origin, brand };
}
