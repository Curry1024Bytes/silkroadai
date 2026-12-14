import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { resolveTenantByHost } from '@/lib/tenant/resolve';
import { extractClientIP } from '../extract-ip';
import { signSession as signVersion } from '../jwt';
import { getCurrentUser, setSessionCookie, signSession } from '../session';
import { linkOrCreateOAuthUser, type OAuthIdentity } from './account-link';
import { clearOAuthCookie, setOAuthCookie } from './cookies';
import { sealSignup, SIGNUP_COOKIE } from './pending-signup';

type Provider = 'google' | 'github';
type Destination =
    '/dashboard' | '/portal/register/password' | '/settings/security' | '/settings/security?reauth=failed';

// Behind the reverse proxy request.url can contain the container hostname. Prefer
// the runtime public URL, then the build-time URL. Clear single-use state on every exit.
function redirect(reqUrl: string, provider: Provider, path: Destination, error?: string) {
    const url = new URL(error ? '/' : path, process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || reqUrl);
    if (error) url.searchParams.set('oauth_error', error);
    const res = NextResponse.redirect(url, { status: 302 });
    clearOAuthCookie(res, `oauth_${provider}_state`);
    if (provider === 'google') clearOAuthCookie(res, 'oauth_google_pkce');
    return res;
}

export function oauthFailure(req: NextRequest, provider: Provider, error: string) {
    return redirect(req.url, provider, '/dashboard', error);
}

// Call only after state and the provider's verified identity have been checked.
export async function finishOAuth(req: NextRequest, identity: OAuthIdentity & { provider: Provider }, state: string) {
    const { provider } = identity;
    if (state.startsWith('security.')) {
        // Reauthentication must never switch, create, or link accounts.
        const user = await getCurrentUser(req);
        const link =
            user &&
            (await prisma.oAuthAccount.findUnique({
                where: { provider_provider_account_id: { provider, provider_account_id: identity.providerAccountId } },
                select: { user_id: true },
            }));
        if (!user || user.status !== 'active' || link?.user_id !== user.id) {
            return redirect(req.url, provider, '/settings/security?reauth=failed');
        }
        const res = redirect(req.url, provider, '/settings/security');
        setSessionCookie(res, await signVersion(user.id, user.session_token_version, provider), req);
        return res;
    }
    const tenant = await resolveTenantByHost(req.headers.get('host'));
    const outcome = await linkOrCreateOAuthUser(identity, tenant.id, tenant.signup_enabled);
    if (!outcome.ok) return oauthFailure(req, provider, outcome.error);
    if (outcome.branch === 4) {
        const res = redirect(req.url, provider, '/portal/register/password');
        setOAuthCookie(res, SIGNUP_COOKIE, await sealSignup(identity, tenant.id));
        return res;
    }
    const userId = outcome.userId;
    prisma.user
        .update({ where: { id: userId }, data: { last_login_at: new Date(), last_login_ip: extractClientIP(req) } })
        .catch(() => console.warn('[oauth] last_login update failed'));
    const session = await signSession(userId, provider);
    const res = redirect(req.url, provider, '/dashboard');
    clearOAuthCookie(res, SIGNUP_COOKIE);
    setSessionCookie(res, session, req);
    return res;
}
