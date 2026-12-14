import { createHmac, randomUUID } from 'node:crypto';
import { EncryptJWT, jwtDecrypt } from 'jose';
import { z } from 'zod';
import type { OAuthIdentity } from './account-link';

export const SIGNUP_COOKIE = 'oauth_pending_signup';
const purposes = { signup: 'llmroute-oauth-registration-v1', handoff: 'llmroute-oauth-handoff-v1' };
const signupClaims = z.object({
    provider: z.enum(['google', 'github']),
    providerAccountId: z.string().min(1).max(255),
    email: z.string().email().max(254),
    nameHint: z.string().max(64).nullish(),
    tenantId: z.string().min(1),
    jti: z.string().uuid(),
});

function proofKey(purpose: string) {
    const secret = process.env.PORTAL_JWT_SECRET;
    if (!secret) throw new Error('Missing PORTAL_JWT_SECRET');
    return createHmac('sha256', secret).update(purpose).digest();
}

// Short-lived proof of verified identity only. No session, password, or provider tokens.
export async function sealIdentityProof(identity: OAuthIdentity, tenantId: string, kind: keyof typeof purposes) {
    const purpose = purposes[kind];
    const claims = signupClaims.parse({
        ...identity,
        nameHint: identity.nameHint?.slice(0, 64),
        tenantId,
        jti: randomUUID(),
    });
    return new EncryptJWT(claims)
        .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
        .setIssuer(purpose)
        .setAudience(purpose)
        .setIssuedAt()
        .setExpirationTime(kind === 'signup' ? '10m' : '60s')
        .encrypt(proofKey(purpose));
}

export async function readIdentityProof(value: string | undefined, kind: keyof typeof purposes) {
    if (!value) return null;
    const purpose = purposes[kind];
    try {
        const { payload } = await jwtDecrypt(value, proofKey(purpose), {
            issuer: purpose,
            audience: purpose,
            keyManagementAlgorithms: ['dir'],
            contentEncryptionAlgorithms: ['A256GCM'],
            maxTokenAge: '10m',
        });
        return signupClaims.parse(payload);
    } catch {
        return null;
    }
}

export const sealSignup = (identity: OAuthIdentity, tenantId: string) =>
    sealIdentityProof(identity, tenantId, 'signup');
export const readSignup = (value?: string) => readIdentityProof(value, 'signup');
