import { NextRequest, NextResponse } from 'next/server';
import { prepareOAuthStart, privateRedirect, setPartnerContext } from '@/lib/auth/oauth/partner';
import { setOAuthCookie } from '@/lib/auth/oauth/cookies';
import { buildGitHubAuthorizeUrl, generateState } from '@/lib/auth/oauth/github';

// Uses Node crypto (randomBytes) — pin runtime so Next doesn't try to put
// this on the Edge.
export const runtime = 'nodejs';

const STATE_COOKIE = 'oauth_github_state';
export async function GET(req?: NextRequest) {
    const clientId = process.env.GITHUB_OAUTH_CLIENT_ID;
    const redirectUri = process.env.GITHUB_OAUTH_REDIRECT_URI;

    if (!clientId || !redirectUri) {
        console.error(
            '[oauth/github/start] missing env: GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_REDIRECT_URI must both be set',
        );
        return NextResponse.json({ error: 'oauth_not_configured' }, { status: 503 });
    }

    const start = await prepareOAuthStart(req, 'github', redirectUri, generateState());
    if (start instanceof NextResponse) return start;
    const { state } = start;
    const authorizeUrl = buildGitHubAuthorizeUrl({ clientId, redirectUri, state });

    const res = privateRedirect(new URL(authorizeUrl));
    setPartnerContext(res, 'github', state, start.relay);
    setOAuthCookie(res, STATE_COOKIE, state);
    return res;
}
