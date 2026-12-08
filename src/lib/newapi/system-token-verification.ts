import 'server-only';

import type { NewApiToken } from './client';
import { formatTokenForDisplay } from './token-format';

const BASE = process.env.NEWAPI_BASE_URL || 'http://localhost:3000';

/**
 * The native key is immutable for its token ID in ordinary new-api token APIs.
 * Callers verify the active, owner-scoped native row and its Portal key hash,
 * then authenticate the exact presented key using the ordinary read-only
 * models endpoint. This leaves the critical-rate-limited reveal endpoint
 * reserved for provisioning.
 */
export async function verifySystemKeyProof(
    token: NewApiToken,
    raw: string,
    alreadyAuthenticated = false,
): Promise<boolean> {
    const key = raw.replace(/^sk-/, '');
    if (!/^[A-Za-z0-9]{48}$/.test(key)) return false;
    const mask = key.slice(0, 4) + '**********' + key.slice(-4);
    if (token.key !== mask) return false;
    if (alreadyAuthenticated) return true;
    const result = await fetch(BASE + '/v1/models', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + formatTokenForDisplay(key) },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
    });
    await result.body?.cancel();
    return result.ok;
}
