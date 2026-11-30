import { NextRequest, NextResponse } from 'next/server';
import { normalizeHost, resolveTenantByHost } from '@/lib/tenant/resolve';
import { signPartnerSiteChallenge } from '@/lib/partner/onboarding';
import { isPartnerTenant } from '@/lib/partner/group';

export async function HEAD(request: NextRequest) {
    const challenge = request.nextUrl.searchParams.get('challenge');
    if (!challenge || !/^[0-9a-f]{32}$/.test(challenge)) return new NextResponse(null, { status: 404 });
    const host = normalizeHost(request.headers.get('host'));
    const tenant = await resolveTenantByHost(host);
    if (!isPartnerTenant(tenant.id) || tenant.status !== 'active' || tenant.primary_domain !== host)
        return new NextResponse(null, { status: 404 });
    return new NextResponse(null, {
        status: 204,
        headers: {
            'Cache-Control': 'no-store',
            'X-LLmRoute-Partner-Site': signPartnerSiteChallenge(host, tenant.id, challenge),
        },
    });
}
