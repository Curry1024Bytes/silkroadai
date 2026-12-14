import { NextResponse } from 'next/server';
import { setOAuthCookie } from '@/lib/auth/oauth/cookies';
import { buildGitHubAuthorizeUrl, generateState } from '@/lib/auth/oauth/github';

// Uses Node crypto (randomBytes) — pin runtime so Next doesn't try to put
// this on the Edge.
export const runtime = 'nodejs';

const STATE_COOKIE = 'oauth_github_state';
export async function GET(req?: Request) {
    const clientId = process.env.GITHUB_OAUTH_CLIENT_ID;
    const redirectUri = process.env.GITHUB_OAUTH_REDIRECT_URI;

    if (!clientId || !redirectUri) {
        console.error(
            '[oauth/github/start] missing env: GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_REDIRECT_URI must both be set',
        );
        return NextResponse.json({ error: 'oauth_not_configured' }, { status: 503 });
    }

    const reauth = req && new URL(req.url).searchParams.get('reauth') === '1';
    const state = (reauth ? 'security.' : '') + generateState();
    const authorizeUrl = buildGitHubAuthorizeUrl({ clientId, redirectUri, state });

    const res = NextResponse.redirect(authorizeUrl, { status: 302 });
    setOAuthCookie(res, STATE_COOKIE, state);
    return res;
}
