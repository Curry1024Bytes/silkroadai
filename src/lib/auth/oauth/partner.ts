import 'server-only';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { EncryptJWT, jwtDecrypt } from 'jose';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { getBoundPartnerOrigin } from '@/lib/tenant/checkout';
import { DOMAIN_RE } from '@/lib/tenant/domain-settings';
import { resolveTenantByHost } from '@/lib/tenant/resolve';
import { getSessionCookie } from '../session';
import { getOAuthCookie } from './cookies';
import { readIdentityProof, sealIdentityProof } from './pending-signup';
import type { OAuthIdentity } from './account-link';

export type Provider = 'google' | 'github';
const PURPOSE = 'llmroute-partner-oauth-v1';
const TTL = 600;
const TICKET_TTL = 60;
const cookie = { path: '/', httpOnly: true, secure: true, sameSite: 'lax' } as const;
const bindingCookie = (provider: Provider) => `__Host-oauth_${provider}_binding`;
const contextCookie = (provider: Provider) => `__Host-oauth_${provider}_context`;
const contextSchema = z.object({
    provider: z.enum(['google', 'github']),
    host: z.string().regex(DOMAIN_RE),
    tenantId: z.string().min(1),
    challenge: z.string().length(64),
    reauth: z.boolean(),
});
type Context = z.infer<typeof contextSchema>;

function digest(...parts: string[]) {
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function key() {
    const secret = process.env.PORTAL_JWT_SECRET;
    if (!secret) throw new Error('Missing PORTAL_JWT_SECRET');
    return createHmac('sha256', secret).update(PURPOSE).digest();
}

// Require the actual HTTPS site, not a URL parameter, forwarded host, API
// domain, tenant fallback or a pending domain claim. Never redirect to raw Host.
export async function partnerSite(host: string, tenantId?: string) {
    if (!DOMAIN_RE.test(host)) return null;
    const tenant = await resolveTenantByHost(host, true).catch(() => null);
    if (!tenant) return null;
    if (tenantId && tenant.id !== tenantId) return null;
    const origin = getBoundPartnerOrigin(host, tenant);
    return origin ? { origin, tenant } : null;
}

export function isCallbackHost(req: NextRequest, redirectUri?: string) {
    if (!redirectUri) return true; // Existing provider handlers return oauth_not_configured.
    const callback = new URL(redirectUri);
    const host = req.headers.get('host')?.toLowerCase();
    return host ? host === callback.host : new URL(req.url).hostname === callback.hostname;
}

export function privateRedirect(url: URL) {
    return NextResponse.redirect(url, {
        status: 302,
        headers: { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' },
    });
}

async function readContext(value: string, provider: Provider) {
    try {
        const { payload } = await jwtDecrypt(value, key(), {
            issuer: PURPOSE,
            audience: provider,
            maxTokenAge: TTL,
            keyManagementAlgorithms: ['dir'],
            contentEncryptionAlgorithms: ['A256GCM'],
        });
        const context = contextSchema.parse(payload);
        return context.provider === provider ? context : null;
    } catch {
        return null;
    }
}

// Start on the partner. Only the verifier's hash leaves the originating browser.
// Reauthentication additionally requires the very same partner session on return.
function browserChallenge(req: NextRequest, verifier: string, reauth: boolean) {
    const session = reauth ? getSessionCookie(req) : '';
    return reauth && !session ? null : digest(verifier, session ?? '');
}

export async function prepareOAuthStart(
    req: NextRequest | undefined,
    provider: Provider,
    redirectUri: string,
    random: string,
) {
    const hub = new URL(redirectUri);
    const host = req?.headers.get('host')?.toLowerCase() ?? (req ? new URL(req.url).host : hub.host);
    const params = new URLSearchParams(req && new URL(req.url).search);
    const reauth = params.get('reauth') === '1';
    const relay = params.get('relay');
    const reject = () => NextResponse.json({ error: 'invalid_oauth_site' }, { status: 403 });
    if (host === hub.host) {
        if (relay === null) return { state: (reauth ? 'security.' : '') + random };
        const context = await readContext(relay, provider);
        if (!context || !(await partnerSite(context.host, context.tenantId))) return reject();
        // State is freshly randomized at the hub, not supplied by the referring site.
        return { state: `partner.${random}`, relay };
    }
    if (!req || relay !== null || hub.protocol !== 'https:') return reject();
    const start = new URL(`/api/auth/oauth/${provider}/start`, hub);
    if (host === `www.${hub.host}`) {
        if (reauth) start.searchParams.set('reauth', '1');
        return privateRedirect(start);
    }
    const site = await partnerSite(host);
    const challenge = browserChallenge(req, random, reauth);
    if (!site || !challenge) return reject();
    const context: Context = { provider, host, tenantId: site.tenant.id, challenge, reauth };
    const sealed = await new EncryptJWT(context)
        .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
        .setIssuer(PURPOSE)
        .setAudience(provider)
        .setIssuedAt()
        .setExpirationTime(`${TTL}s`)
        .encrypt(key());
    start.searchParams.set('relay', sealed);
    const res = privateRedirect(start);
    res.cookies.set(bindingCookie(provider), random, { ...cookie, maxAge: TTL });
    return res;
}

export function setPartnerContext(res: NextResponse, provider: Provider, state: string, relay?: string) {
    if (relay) res.cookies.set(contextCookie(provider), `${state}:${relay}`, { ...cookie, maxAge: TTL });
}

export function clearPartnerContext(res: NextResponse, provider: Provider) {
    res.cookies.set(contextCookie(provider), '', { ...cookie, maxAge: 0 });
}

// Both consent errors and successes must refer to the current hub flow. A
// missing/expired partner context must NEVER fall through to platform login.
export async function partnerCallback(req: NextRequest, provider: Provider) {
    const state = new URL(req.url).searchParams.get('state');
    if (!state?.startsWith('partner.') || state !== getOAuthCookie(req, `oauth_${provider}_state`)) return null;
    const value = req.cookies.get(contextCookie(provider))?.value;
    if (!value?.startsWith(`${state}:`)) return null;
    const context = await readContext(value.slice(state.length + 1), provider);
    if (!context) return null;
    const site = await partnerSite(context.host, context.tenantId);
    return site && { ...context, origin: site.origin };
}

function ticketDigest(ticket: string, context: Context) {
    return digest(ticket, context.challenge, context.host, context.tenantId, context.provider, String(context.reauth));
}

// A ticket alone is insufficient to retrieve identity. No provider tokens,
// email, session or signed registration proof appears in the redirect URL.
export async function issueHandoff(context: Context & { origin: string }, identity: OAuthIdentity) {
    const ticket = randomBytes(32).toString('hex');
    const proof = await sealIdentityProof(identity, context.tenantId, 'handoff');
    const now = Date.now();
    await prisma.oAuthHandoff.deleteMany({ where: { expires_at: { lte: new Date(now) } } });
    await prisma.oAuthHandoff.create({
        data: {
            digest: ticketDigest(ticket, context),
            proof,
            expires_at: new Date(now + TICKET_TTL * 1000),
        },
    });
    const url = new URL('/api/auth/oauth/handoff', context.origin);
    url.searchParams.set('provider', context.provider);
    url.searchParams.set('ticket', ticket);
    if (context.reauth) url.searchParams.set('reauth', '1');
    return privateRedirect(url);
}

export async function redeemHandoff(req: NextRequest, context: Omit<Context, 'challenge'>, ticket: string) {
    const verifier = req.cookies.get(bindingCookie(context.provider))?.value;
    if (!verifier || !/^[a-f0-9]{64}$/.test(ticket)) return null;
    const challenge = browserChallenge(req, verifier, context.reauth);
    if (!challenge) return null;
    const hash = ticketDigest(ticket, { ...context, challenge });
    // One conditional DELETE ... RETURNING across all processes. An invalid
    // browser cannot consume another browser's ticket, even concurrently.
    const [row] = await prisma.$queryRaw<{ proof: string }[]>`
        DELETE FROM oauth_handoffs WHERE digest = ${hash} AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC')
        RETURNING proof`;
    const identity = row && (await readIdentityProof(row.proof, 'handoff'));
    if (!identity || identity.tenantId !== context.tenantId || identity.provider !== context.provider) return null;
    return identity;
}

export function clearBinding(res: NextResponse, provider: Provider) {
    res.cookies.set(bindingCookie(provider), '', { ...cookie, maxAge: 0 });
}
