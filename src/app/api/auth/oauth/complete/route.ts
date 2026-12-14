import { hash } from 'bcryptjs';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { extractClientIP } from '@/lib/auth/extract-ip';
import { signSession } from '@/lib/auth/jwt';
import { createOAuthUserWithPassword } from '@/lib/auth/oauth/account-link';
import { clearOAuthCookie, getOAuthCookie } from '@/lib/auth/oauth/cookies';
import { readSignup, SIGNUP_COOKIE } from '@/lib/auth/oauth/pending-signup';
import { isSameOriginPasswordRequest, passwordFields, passwordsMatch } from '@/lib/auth/password-request';
import { setSessionCookie } from '@/lib/auth/session';
import { resolveTenantByHost } from '@/lib/tenant/resolve';

const schema = z.strictObject({ signupId: z.string().uuid(), ...passwordFields }).refine(passwordsMatch);

export async function POST(req: NextRequest) {
    if (!isSameOriginPasswordRequest(req)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    const parsed = schema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'invalid_input' }, { status: 400 });

    const signup = await readSignup(getOAuthCookie(req, SIGNUP_COOKIE));
    // Another tab may have started signup with a different Google or GitHub account.
    if (!signup || signup.jti !== parsed.data.signupId) {
        return NextResponse.json({ error: 'signup_expired' }, { status: 401 });
    }
    const tenant = await resolveTenantByHost(req.headers.get('host'), true);
    if (tenant.id !== signup.tenantId || tenant.status !== 'active' || !tenant.signup_enabled) {
        return NextResponse.json({ error: 'signup_disabled' }, { status: 403 });
    }
    const outcome = await createOAuthUserWithPassword(
        signup,
        await hash(parsed.data.newPassword, 12),
        tenant.id,
        extractClientIP(req),
    );
    if (!outcome.ok) {
        return NextResponse.json({ error: outcome.error }, { status: outcome.error === 'link_conflict' ? 409 : 503 });
    }
    const res = NextResponse.json({ ok: true });
    clearOAuthCookie(res, SIGNUP_COOKIE, req);
    setSessionCookie(res, await signSession(outcome.userId, outcome.tokenVersion), req);
    return res;
}
