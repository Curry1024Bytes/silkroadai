import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { resolveTenantByHost } from '@/lib/tenant/resolve';
import { extractClientIP } from '../extract-ip';
import { signSession as signVersion } from '../jwt';
import { getCurrentUser, setSessionCookie, signSession } from '../session';
import { linkOrCreateOAuthUser, type OAuthIdentity } from './account-link';
import { clearOAuthCookie, getOAuthCookie, setOAuthCookie } from './cookies';
import { clearPartnerContext, issueHandoff, partnerCallback, privateRedirect, type Provider } from './partner';
import { sealSignup, SIGNUP_COOKIE } from './pending-signup';

type Identity = OAuthIdentity & { provider: Provider };
type Site = { origin: string; tenant: { id: string; signup_enabled: boolean } };

function platformBase(req: NextRequest) {
    return process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || req.url;
}

function clearCallback(res: NextResponse, provider: Provider) {
    clearOAuthCookie(res, `oauth_${provider}_state`);
    if (provider === 'google') clearOAuthCookie(res, 'oauth_google_pkce');
    clearPartnerContext(res, provider);
    return res;
}

function failure(base: string, error: string, partner = false, reauth = false) {
    const url = new URL(reauth ? '/settings/security' : partner ? '/login' : '/', base);
    if (reauth) url.searchParams.set('reauth', 'failed');
    else url.searchParams.set('oauth_error', error);
    return privateRedirect(url);
}

export async function oauthFailure(req: NextRequest, provider: Provider, error: string) {
    // A previous tab may return after this browser has started another login.
    // Don't erase the newer state, PKCE verifier or partner context in that case.
    const current = getOAuthCookie(req, `oauth_${provider}_state`);
    if (current && current !== new URL(req.url).searchParams.get('state')) {
        return failure(platformBase(req), error);
    }
    const context = await partnerCallback(req, provider);
    const res = context ? failure(context.origin, error, true, context.reauth) : failure(platformBase(req), error);
    return clearCallback(res, provider);
}

// Call only after state and the provider's verified identity have been checked.
export async function finishOAuth(req: NextRequest, identity: Identity, state: string) {
    const { provider } = identity;
    if (state.startsWith('partner.')) {
        const context = await partnerCallback(req, provider);
        if (!context) return clearCallback(failure(platformBase(req), 'state_mismatch'), provider);
        try {
            return clearCallback(await issueHandoff(context, identity), provider);
        } catch {
            console.warn('[oauth] could not issue partner handoff');
            return clearCallback(failure(context.origin, 'oauth_failed', true, context.reauth), provider);
        }
    }
    return clearCallback(await finishOnSite(req, identity, state.startsWith('security.')), provider);
}

// The hub never signs in the partner customer. Only the originating host may link,
// issue a session, or begin password signup after consuming the browser-bound proof.
export async function finishOnSite(req: NextRequest, identity: Identity, reauth: boolean, site?: Site) {
    const { provider } = identity;
    const base = site?.origin ?? platformBase(req);
    if (reauth) {
        // Reauthentication must never switch, create, or link accounts.
        const user = await getCurrentUser(req);
        const link =
            user &&
            (await prisma.oAuthAccount.findUnique({
                where: { provider_provider_account_id: { provider, provider_account_id: identity.providerAccountId } },
                select: { user_id: true },
            }));
        if (
            !user ||
            user.status !== 'active' ||
            link?.user_id !== user.id ||
            (site && user.tenant_id !== site.tenant.id)
        ) {
            return privateRedirect(new URL('/settings/security?reauth=failed', base));
        }
        const res = privateRedirect(new URL('/settings/security', base));
        setSessionCookie(res, await signVersion(user.id, user.session_token_version, provider), req);
        return res;
    }
    const tenant = site?.tenant ?? (await resolveTenantByHost(req.headers.get('host'), true));
    const outcome = await linkOrCreateOAuthUser(identity, tenant.id, tenant.signup_enabled);
    if (!outcome.ok) return failure(base, outcome.error, !!site);
    if (outcome.branch === 4) {
        const res = privateRedirect(new URL('/portal/register/password', base));
        setOAuthCookie(res, SIGNUP_COOKIE, await sealSignup(identity, tenant.id), req);
        return res;
    }
    const userId = outcome.userId;
    prisma.user
        .update({ where: { id: userId }, data: { last_login_at: new Date(), last_login_ip: extractClientIP(req) } })
        .catch(() => console.warn('[oauth] last_login update failed'));
    const session = await signSession(userId, provider);
    const res = privateRedirect(new URL('/dashboard', base));
    clearOAuthCookie(res, SIGNUP_COOKIE, req);
    setSessionCookie(res, session, req);
    return res;
}
