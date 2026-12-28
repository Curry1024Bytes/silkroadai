import 'server-only';

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const VERIFY_TIMEOUT_MS = 5_000;

export type TurnstileVerification = { ok: true } | { ok: false; reason: 'not_configured' | 'invalid' | 'unavailable' };

/** Public widget key; safe to pass from a server component to an authentication form. */
export function getTurnstileSiteKey(): string {
    return process.env.TURNSTILE_SITE_KEY?.trim() ?? '';
}

/**
 * Verify a Turnstile response on the server. Authentication flows fail closed when
 * keys are absent or Siteverify is unavailable; browser-side success alone is
 * never trusted.
 */
export async function verifyTurnstileToken(
    token: string,
    remoteIp: string | null,
    expectedHost: string,
    expectedAction: 'register' | 'login' = 'register',
): Promise<TurnstileVerification> {
    const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
    if (!secret) return { ok: false, reason: 'not_configured' };
    if (!token || token.length > 2_048) return { ok: false, reason: 'invalid' };

    const form = new URLSearchParams({ secret, response: token });
    if (remoteIp) form.set('remoteip', remoteIp);

    try {
        const response = await fetch(SITEVERIFY_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: form,
            signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
            cache: 'no-store',
        });
        if (!response.ok) return { ok: false, reason: 'unavailable' };
        const result = (await response.json()) as { success?: unknown; hostname?: unknown; action?: unknown };
        return result.success === true && result.hostname === expectedHost && result.action === expectedAction
            ? { ok: true }
            : { ok: false, reason: 'invalid' };
    } catch {
        return { ok: false, reason: 'unavailable' };
    }
}
