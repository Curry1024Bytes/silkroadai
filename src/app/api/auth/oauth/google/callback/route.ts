import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import {
    exchangeCodeForTokens,
    verifyGoogleIdToken,
    GoogleOAuthError,
    type GoogleIdTokenClaims,
} from '@/lib/auth/oauth/google';
import { isCallbackHost } from '@/lib/auth/oauth/partner';
import { finishOAuth, oauthFailure } from '@/lib/auth/oauth/finish';
import { getOAuthCookie } from '@/lib/auth/oauth/cookies';

// Uses prisma + jose + Node fetch — pin runtime so Next doesn't try to put
// this on the Edge.
export const runtime = 'nodejs';

const STATE_COOKIE = 'oauth_google_state';
const PKCE_COOKIE = 'oauth_google_pkce';
const PROVIDER = 'google';

export async function GET(req: NextRequest) {
    const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI;
    if (!isCallbackHost(req, redirectUri)) {
        return NextResponse.json({ error: 'invalid_oauth_site' }, { status: 403 });
    }
    const url = new URL(req.url);
    const code = url.searchParams.get('code');
    const stateFromQuery = url.searchParams.get('state');
    const oauthError = url.searchParams.get('error');

    // Google bounced the user back with an error (e.g. they hit "deny" on
    // the consent screen). Surface a friendly code so the homepage can show a
    // banner — no need to log loudly, this is a normal user choice.
    if (oauthError) {
        return oauthFailure(req, PROVIDER, 'google_denied');
    }

    if (!code || !stateFromQuery) {
        return oauthFailure(req, PROVIDER, 'missing_code_or_state');
    }

    const stateCookie = getOAuthCookie(req, STATE_COOKIE);
    const pkceCookie = getOAuthCookie(req, PKCE_COOKIE);

    // Both cookies must exist AND state must match. Cookie absence means the
    // user came in cold (bookmarked callback URL?) or cookies were stripped
    // by sameSite — either way we can't trust the request.
    if (!stateCookie || !pkceCookie || stateCookie !== stateFromQuery) {
        return oauthFailure(req, PROVIDER, 'state_mismatch');
    }

    const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    if (!clientId || !clientSecret || !redirectUri) {
        console.error(
            '[oauth/google/callback] missing env: GOOGLE_OAUTH_CLIENT_ID/SECRET/REDIRECT_URI must all be set',
        );
        return oauthFailure(req, PROVIDER, 'oauth_not_configured');
    }

    let claims: GoogleIdTokenClaims;
    try {
        const tokens = await exchangeCodeForTokens({
            code,
            codeVerifier: pkceCookie,
            clientId,
            clientSecret,
            redirectUri,
        });
        claims = await verifyGoogleIdToken({
            idToken: tokens.id_token,
            clientId,
        });
    } catch (err) {
        if (err instanceof GoogleOAuthError) {
            console.warn(`[oauth/google/callback] ${err.code}: ${err.message}`);
            return oauthFailure(req, PROVIDER, err.code);
        }
        console.error('[oauth/google/callback] unexpected token/verify failure:', err);
        // W5 D4: GoogleOAuthError is "expected" (bad code, expired id_token,
        // etc — surface to user, no alert). Anything else slipping through is
        // a real problem (jose lib bug, network, etc) — Sentry it.
        Sentry.captureException(err, { tags: { area: 'oauth-google-callback' } });
        return oauthFailure(req, PROVIDER, 'oauth_failed');
    }

    return finishOAuth(
        req,
        {
            provider: PROVIDER,
            providerAccountId: claims.sub,
            email: claims.email,
            nameHint: claims.name,
        },
        stateFromQuery,
    );
}
