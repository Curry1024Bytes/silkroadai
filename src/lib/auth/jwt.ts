import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { hostOnlyCookiesEnabled } from './cookie-policy';

const SECRET_RAW = process.env.PORTAL_JWT_SECRET;
if (!SECRET_RAW) {
    throw new Error('Missing required env var: PORTAL_JWT_SECRET');
}
const SECRET = new TextEncoder().encode(SECRET_RAW);

const EXPIRES = process.env.PORTAL_JWT_EXPIRES || '7d';
const ISSUER = 'silkroadai-portal';
// Legacy JWTs may still be present in parent-domain cookies after cutover.
// Require the new audience in host-only mode, even on a manually supplied token.
const HOST_ONLY_AUDIENCE = 'llmroute-portal-host-only';

/**
 * Sign a session JWT.
 *
 * `tokenVersion` is the caller's current `User.session_token_version` snapshot.
 * It's embedded as `tv` in the JWT payload; `verifySession` re-checks it
 * against the live DB value, so bumping `User.session_token_version` (e.g. on
 * password reset) invalidates every existing session for that user without us
 * having to maintain a server-side blacklist.
 */
export async function signSession(userId: string, tokenVersion: number, oauth?: 'google' | 'github'): Promise<string> {
    const jwt = new SignJWT({ sub: userId, tv: tokenVersion, oauth })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuer(ISSUER)
        .setJti(randomUUID())
        .setIssuedAt()
        .setExpirationTime(EXPIRES);
    if (hostOnlyCookiesEnabled()) jwt.setAudience(HOST_ONLY_AUDIENCE);
    return await jwt.sign(SECRET);
}

export interface SessionPayload {
    userId: string;
    tokenVersion: number;
}

/**
 * Verify a session JWT — signature, issuer, expiry. Returns the embedded
 * userId + tokenVersion so the caller (typically `getCurrentUser`) can
 * compare `tv` against the live `User.session_token_version` column. Returns
 * null on any verification failure (don't throw — callers branch on null).
 */
async function verifiedClaims(token: string) {
    try {
        const hostOnly = hostOnlyCookiesEnabled();
        const { payload } = await jwtVerify(token, SECRET, {
            issuer: ISSUER,
            audience: hostOnly ? HOST_ONLY_AUDIENCE : undefined,
        });
        if (
            !hostOnly &&
            (payload.aud === HOST_ONLY_AUDIENCE ||
                (Array.isArray(payload.aud) && payload.aud.includes(HOST_ONLY_AUDIENCE)))
        ) {
            return null;
        }
        if (typeof payload.sub !== 'string') return null;
        if (typeof payload.tv !== 'number') return null;
        return {
            userId: payload.sub,
            tokenVersion: payload.tv,
            exp: payload.exp,
            iat: payload.iat,
            oauth: payload.oauth,
        };
    } catch {
        return null;
    }
}

export async function verifySession(token: string): Promise<SessionPayload | null> {
    const session = await verifiedClaims(token);
    return session && { userId: session.userId, tokenVersion: session.tokenVersion };
}

export async function verifySessionWithExpiry(token: string): Promise<(SessionPayload & { expiresAt: Date }) | null> {
    const session = await verifiedClaims(token);
    if (!session || session.exp === undefined) return null;
    return { userId: session.userId, tokenVersion: session.tokenVersion, expiresAt: new Date(session.exp * 1000) };
}

// The proof is scoped to the actual OAuth session, never the user's global last_login_at.
export async function recentOAuthProvider(token?: string) {
    const claims = token && (await verifiedClaims(token));
    if (!claims || typeof claims.iat !== 'number') return null;
    const age = Math.floor(Date.now() / 1000) - claims.iat;
    if (age < 0 || age >= 600) return null;
    return claims.oauth === 'google' || claims.oauth === 'github' ? claims.oauth : null;
}
