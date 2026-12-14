import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { normalizeHost } from '@/lib/tenant/resolve';
import { signPartnerSiteChallenge } from '@/lib/partner/onboarding';

export async function HEAD(request: NextRequest) {
    const challenge = request.nextUrl.searchParams.get('challenge');
    const domain = normalizeHost(request.headers.get('host'));
    if (!domain || !challenge || !/^[0-9a-f]{32}$/.test(challenge)) return new NextResponse(null, { status: 404 });
    const row = await prisma.partnerApiDomain.findFirst({
        where: {
            domain,
            tenant: { status: 'active' },
            OR: [{ state: 'active' }, { state: 'verified', valid_until: { gt: new Date() } }],
        },
    });
    if (!row) return new NextResponse(null, { status: 404 });
    return new NextResponse(null, {
        status: 204,
        headers: {
            'Cache-Control': 'no-store',
            'X-LLmRoute-Partner-Site': signPartnerSiteChallenge(domain, row.tenant_id, challenge, true),
        },
    });
}
