import { NextResponse } from 'next/server';
import { setOAuthCookie } from '@/lib/auth/oauth/cookies';
import {
    buildGoogleAuthorizeUrl,
    generatePkceVerifier,
    generateState,
    pkceChallengeFromVerifier,
} from '@/lib/auth/oauth/google';

// Uses Node crypto (randomBytes / createHash) — pin runtime so Next doesn't
// try to put this on the Edge.
export const runtime = 'nodejs';

const STATE_COOKIE = 'oauth_google_state';
const PKCE_COOKIE = 'oauth_google_pkce';
export async function GET(req?: Request) {
    const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI;

    if (!clientId || !redirectUri) {
        console.error(
            '[oauth/google/start] missing env: GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_REDIRECT_URI must both be set',
        );
        return NextResponse.json({ error: 'oauth_not_configured' }, { status: 503 });
    }

    const reauth = req && new URL(req.url).searchParams.get('reauth') === '1';
    const state = (reauth ? 'security.' : '') + generateState();
    const codeVerifier = generatePkceVerifier();
    const codeChallenge = pkceChallengeFromVerifier(codeVerifier);

    const authorizeUrl = buildGoogleAuthorizeUrl({
        clientId,
        redirectUri,
        state,
        codeChallenge,
    });

    const res = NextResponse.redirect(authorizeUrl, { status: 302 });
    setOAuthCookie(res, STATE_COOKIE, state);
    setOAuthCookie(res, PKCE_COOKIE, codeVerifier);
    return res;
}
