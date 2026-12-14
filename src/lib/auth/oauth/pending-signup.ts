import { createHmac, randomUUID } from 'node:crypto';
import { EncryptJWT, jwtDecrypt } from 'jose';
import { z } from 'zod';
import type { OAuthIdentity } from './account-link';

export const SIGNUP_COOKIE = 'oauth_pending_signup';
const PURPOSE = 'llmroute-oauth-registration-v1';
const signupClaims = z.object({
    provider: z.enum(['google', 'github']),
    providerAccountId: z.string().min(1).max(255),
    email: z.string().email().max(254),
    nameHint: z.string().max(64).nullish(),
    tenantId: z.string().min(1),
    jti: z.string().uuid(),
});

function signupKey() {
    const secret = process.env.PORTAL_JWT_SECRET;
    if (!secret) throw new Error('Missing PORTAL_JWT_SECRET');
    return createHmac('sha256', secret).update(PURPOSE).digest();
}

// Short-lived proof of verified identity only. No session, password, or provider tokens.
export async function sealSignup(identity: OAuthIdentity, tenantId: string) {
    const claims = signupClaims.parse({
        ...identity,
        nameHint: identity.nameHint?.slice(0, 64),
        tenantId,
        jti: randomUUID(),
    });
    return new EncryptJWT(claims)
        .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
        .setIssuer(PURPOSE)
        .setAudience(PURPOSE)
        .setIssuedAt()
        .setExpirationTime('10m')
        .encrypt(signupKey());
}

export async function readSignup(value?: string) {
    if (!value) return null;
    try {
        const { payload } = await jwtDecrypt(value, signupKey(), {
            issuer: PURPOSE,
            audience: PURPOSE,
            keyManagementAlgorithms: ['dir'],
            contentEncryptionAlgorithms: ['A256GCM'],
            maxTokenAge: '10m',
        });
        return signupClaims.parse(payload);
    } catch {
        return null;
    }
}
