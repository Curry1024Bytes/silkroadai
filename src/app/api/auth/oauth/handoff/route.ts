import { NextRequest, NextResponse } from 'next/server';
import { finishOnSite } from '@/lib/auth/oauth/finish';
import { clearBinding, partnerSite, privateRedirect, redeemHandoff } from '@/lib/auth/oauth/partner';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
    const host = req.headers.get('host')?.toLowerCase() ?? '';
    const site = await partnerSite(host);
    if (!site) return NextResponse.json({ error: 'invalid_oauth_site' }, { status: 403 });
    const params = new URL(req.url).searchParams;
    const provider = params.get('provider');
    const reauth = params.get('reauth') === '1';
    const failed = () =>
        privateRedirect(
            new URL(reauth ? '/settings/security?reauth=failed' : '/login?oauth_error=state_mismatch', site.origin),
        );
    if (provider !== 'google' && provider !== 'github') return failed();
    const identity = await redeemHandoff(
        req,
        { provider, host, tenantId: site.tenant.id, reauth },
        params.get('ticket') ?? '',
    );
    if (!identity) return failed();
    const res = await finishOnSite(req, identity, reauth, site);
    clearBinding(res, provider);
    return res;
}
