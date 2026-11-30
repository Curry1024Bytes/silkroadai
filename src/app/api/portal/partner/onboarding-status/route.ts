import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentUser } from '@/lib/auth/session';
import { prisma } from '@/lib/db';
import { getOwnedPartnerOperatingBalance } from '@/lib/partner/operating-activity';
import { getPartnerOnboarding } from '@/lib/partner/onboarding';

const headers = { 'Cache-Control': 'private, no-store' };
const signupSchema = z.strictObject({ signupEnabled: z.boolean() });

export async function GET(request: NextRequest) {
    const user = await getCurrentUser(request);
    if (!user) return NextResponse.json({ error: 'invalid_credentials' }, { status: 401, headers });
    if (user.status !== 'active' || request.nextUrl.searchParams.get('account') !== user.id) {
        return NextResponse.json({ activated: false }, { headers });
    }
    const operating = await getOwnedPartnerOperatingBalance(user);
    return NextResponse.json({ activated: operating?.active === true }, { headers });
}

export async function PATCH(request: NextRequest) {
    const origin = request.headers.get('origin');
    const host = request.headers.get('host') ?? request.nextUrl.host;
    const fetchSite = request.headers.get('sec-fetch-site');
    if (
        (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') ||
        (origin && (!URL.canParse(origin) || new URL(origin).host !== host))
    ) {
        return NextResponse.json({ error: 'invalid_origin' }, { status: 403, headers });
    }
    const user = await getCurrentUser(request);
    if (!user) return NextResponse.json({ error: 'invalid_credentials' }, { status: 401, headers });
    const operating = await getOwnedPartnerOperatingBalance(user);
    if (!user.tenant_id || user.status !== 'active' || !operating?.active)
        return NextResponse.json({ error: 'not_partner_owner' }, { status: 403, headers });

    const parsed = signupSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'invalid_input' }, { status: 400, headers });
    const signupEnabled = parsed.data.signupEnabled;
    const readiness = signupEnabled ? await getPartnerOnboarding(user.tenant_id) : null;
    if (signupEnabled && (!readiness?.domainReady || !readiness.retailReady)) {
        return NextResponse.json(
            { message: '请先接通站点 HTTPS，并确认至少一个模型的零售价已生效。' },
            { status: 409, headers },
        );
    }
    const result = await prisma.tenant.updateMany({
        where: {
            id: user.tenant_id,
            partner_owner_id: user.id,
            status: 'active',
            ...(readiness
                ? {
                      primary_domain: readiness.domain,
                      price_revision: readiness.priceRevision,
                      partner_price_sync_pending: false,
                  }
                : {}),
        },
        data: { signup_enabled: signupEnabled },
    });
    if (result.count !== 1) {
        return NextResponse.json({ message: '站点配置已变更，请刷新页面后重试。' }, { status: 409, headers });
    }
    return NextResponse.json({ signupEnabled }, { headers });
}
