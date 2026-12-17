import 'server-only';
import type { NextRequest } from 'next/server';
import { getPricingViewer, loadPartnerPriceDisplay } from '@/lib/partner/display-pricing';
import { loadPlazaData } from './plaza-data';

/** Both initial render and refresh preview the storefront, even for the verified owner. */
export async function loadPlazaForRequest(request: NextRequest) {
    const { user, tenantId, forOwner } = await getPricingViewer(request);
    const retail = await loadPartnerPriceDisplay(tenantId, { forOwner: false });
    return { tenantId, isOwner: forOwner, catalog: await loadPlazaData(user, retail) };
}
