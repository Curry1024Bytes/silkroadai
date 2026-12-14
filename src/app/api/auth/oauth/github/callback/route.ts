import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import {
    exchangeCodeForToken,
    fetchGitHubUser,
    fetchGitHubVerifiedPrimaryEmail,
    GitHubOAuthError,
} from '@/lib/auth/oauth/github';
import { isCallbackHost } from '@/lib/auth/oauth/partner';
import { finishOAuth, oauthFailure } from '@/lib/auth/oauth/finish';
import { getOAuthCookie } from '@/lib/auth/oauth/cookies';

// Uses prisma + Node fetch — pin runtime so Next doesn't try to put this on
// the Edge.
export const runtime = 'nodejs';

const STATE_COOKIE = 'oauth_github_state';
const PROVIDER = 'github';

export async function GET(req: NextRequest) {
    const redirectUri = process.env.GITHUB_OAUTH_REDIRECT_URI;
    if (!isCallbackHost(req, redirectUri)) {
        return NextResponse.json({ error: 'invalid_oauth_site' }, { status: 403 });
    }
    const url = new URL(req.url);
    const code = url.searchParams.get('code');
    const stateFromQuery = url.searchParams.get('state');
    const oauthError = url.searchParams.get('error');

    if (oauthError) {
        // GitHub bounced the user back with an error (typically because they
        // hit "Cancel" on the authorize screen). Surface as github_denied;
        // not worth a console.error since it's a normal user choice.
        return oauthFailure(req, PROVIDER, 'github_denied');
    }
    if (!code || !stateFromQuery) {
        return oauthFailure(req, PROVIDER, 'missing_code_or_state');
    }

    const stateCookie = getOAuthCookie(req, STATE_COOKIE);
    if (!stateCookie || stateCookie !== stateFromQuery) {
        return oauthFailure(req, PROVIDER, 'state_mismatch');
    }

    const clientId = process.env.GITHUB_OAUTH_CLIENT_ID;
    const clientSecret = process.env.GITHUB_OAUTH_CLIENT_SECRET;
    if (!clientId || !clientSecret || !redirectUri) {
        console.error(
            '[oauth/github/callback] missing env: GITHUB_OAUTH_CLIENT_ID/SECRET/REDIRECT_URI must all be set',
        );
        return oauthFailure(req, PROVIDER, 'oauth_not_configured');
    }

    let providerAccountId: string;
    let email: string;
    let nameHint: string | null;
    try {
        const tokenRes = await exchangeCodeForToken({
            code,
            clientId,
            clientSecret,
            redirectUri,
        });
        const ghUser = await fetchGitHubUser(tokenRes.access_token);
        const primaryEmail = await fetchGitHubVerifiedPrimaryEmail(tokenRes.access_token);
        providerAccountId = String(ghUser.id);
        email = primaryEmail;
        nameHint = ghUser.name ?? ghUser.login;
    } catch (err) {
        if (err instanceof GitHubOAuthError) {
            console.warn(`[oauth/github/callback] ${err.code}: ${err.message}`);
            return oauthFailure(req, PROVIDER, err.code);
        }
        console.error('[oauth/github/callback] unexpected token/identity failure:', err);
        // W5 D4: GitHubOAuthError is "expected" (sig fail / email not verified
        // / etc) — surface to user, no alert. Anything else is a real ops
        // problem (network / GitHub API outage / etc) — Sentry it.
        Sentry.captureException(err, { tags: { area: 'oauth-github-callback' } });
        return oauthFailure(req, PROVIDER, 'oauth_failed');
    }

    return finishOAuth(
        req,
        {
            provider: PROVIDER,
            providerAccountId,
            email,
            nameHint,
        },
        stateFromQuery,
    );
}
