import { NextRequest, NextResponse } from 'next/server';
import { prepareOAuthStart, privateRedirect, setPartnerContext } from '@/lib/auth/oauth/partner';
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
export async function GET(req?: NextRequest) {
    const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI;

    if (!clientId || !redirectUri) {
        console.error(
            '[oauth/google/start] missing env: GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_REDIRECT_URI must both be set',
        );
        return NextResponse.json({ error: 'oauth_not_configured' }, { status: 503 });
    }

    const start = await prepareOAuthStart(req, 'google', redirectUri, generateState());
    if (start instanceof NextResponse) return start;
    const { state } = start;
    const codeVerifier = generatePkceVerifier();
    const codeChallenge = pkceChallengeFromVerifier(codeVerifier);

    const authorizeUrl = buildGoogleAuthorizeUrl({
        clientId,
        redirectUri,
        state,
        codeChallenge,
    });

    const res = privateRedirect(new URL(authorizeUrl));
    setPartnerContext(res, 'google', state, start.relay);
    setOAuthCookie(res, STATE_COOKIE, state);
    setOAuthCookie(res, PKCE_COOKIE, codeVerifier);
    return res;
}
