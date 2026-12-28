import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { compare } from 'bcryptjs';
import { prisma } from '@/lib/db';
import { signSession } from '@/lib/auth/jwt';
import { setSessionCookie } from '@/lib/auth/session';
import { extractClientIP } from '@/lib/auth/extract-ip';
import { verifyTurnstileToken } from '@/lib/auth/turnstile';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { normalizeHost, resolveTenantByHost } from '@/lib/tenant/resolve';
import { registrationOrigin, sendUserEmailVerification } from '@/lib/auth/email-verification';

// bcryptjs + prisma adapter-pg are Node-native; pin runtime so Next doesn't
// try to put this on the Edge.
export const runtime = 'nodejs';

// Real-shape bcrypt hash that always rejects. Used as a fallback target when
// the requested email doesn't exist, so an attacker can't tell users apart by
// timing the response. Format must be valid for bcryptjs.compare not to throw;
// the hash itself is unreachable (it's the bcrypt of a 32-byte random string
// generated once and discarded). Hashes a never-equal-to-anything sentinel.
const TIMING_DEFENSE_HASH = '$2a$12$abcdefghijklmnopqrstuOAk1FzbS9Vct.pRNW8a3VG9JaMvOaJfa';

const LoginSchema = z.object({
    email: z
        .string()
        .email()
        .max(254)
        .transform((s) => s.trim().toLowerCase()),
    password: z.string().min(1).max(128),
    human_token: z
        .string()
        .max(2_048)
        .optional()
        .transform((token) => token?.trim() || undefined),
});

export async function POST(req: NextRequest) {
    try {
        return await handleLogin(req);
    } catch (err) {
        // W5 D4: zod / 401 paths return early WITHOUT throwing — they don't
        // reach here. Anything that throws is genuinely unexpected (DB
        // outage, bcrypt crash, etc) — Sentry it then re-throw so Next.js
        // returns its standard 500. We don't return a custom error body
        // because we don't want to leak internal details.
        Sentry.captureException(err, { tags: { area: 'login' } });
        throw err;
    }
}

async function handleLogin(req: NextRequest) {
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
    }

    const parsed = LoginSchema.safeParse(body);
    if (!parsed.success) {
        return NextResponse.json(
            { error: 'invalid_input', issues: parsed.error.flatten().fieldErrors },
            { status: 400 },
        );
    }
    const { email, password, human_token } = parsed.data;

    const host = req.headers.get('host');
    const tenant = host ? await resolveTenantByHost(host, true) : null;
    if (tenant?.id === PLATFORM_TENANT_ID) {
        if (!human_token) {
            return NextResponse.json({ error: 'human_verification_failed' }, { status: 400 });
        }
        const captcha = await verifyTurnstileToken(human_token, extractClientIP(req), normalizeHost(host), 'login');
        if (!captcha.ok) {
            if (captcha.reason === 'not_configured' || captcha.reason === 'unavailable') {
                return NextResponse.json({ error: 'human_verification_unavailable' }, { status: 503 });
            }
            return NextResponse.json({ error: 'human_verification_failed' }, { status: 400 });
        }
    }

    const user = await prisma.user.findUnique({
        where: { email },
        include: {
            owned_partner_tenant: { select: { id: true } },
            keys: {
                where: { status: 'active' },
                orderBy: { created_at: 'asc' },
                take: 1,
            },
        },
    });

    // Always run bcrypt.compare even when the user doesn't exist, so timing
    // doesn't leak existence. The fallback hash is unreachable.
    const pending = user
        ? null
        : await prisma.pendingCustomerRegistration.findUnique({
              where: { email },
              select: { password_hash: true, tenant_id: true, expires_at: true },
          });
    const hashToCheck = user?.password_hash ?? pending?.password_hash ?? TIMING_DEFENSE_HASH;
    const ok = await compare(password, hashToCheck);

    if (pending && ok && pending.expires_at > new Date()) {
        const requestTenant = tenant ?? (await resolveTenantByHost(host, true));
        if (requestTenant.id === pending.tenant_id && registrationOrigin(host, requestTenant)) {
            return NextResponse.json({ error: 'email_not_verified' }, { status: 403 });
        }
    }

    if (!user?.password_hash || !ok) {
        return NextResponse.json({ error: 'invalid_credentials' }, { status: 401 });
    }

    // Refusing logins for disabled / banned accounts (still 401, no leak).
    if (user.status !== 'active') {
        return NextResponse.json({ error: 'invalid_credentials' }, { status: 401 });
    }

    if (host) {
        const requestTenant = tenant ?? (await resolveTenantByHost(host, true));
        if (
            requestTenant.id !== PLATFORM_TENANT_ID &&
            (user.tenant_id !== requestTenant.id || requestTenant.status !== 'active')
        ) {
            return NextResponse.json({ error: 'invalid_credentials' }, { status: 401 });
        }
    }

    // Existing cookies remain valid. Only a new password login triggers the
    // gate. Staff status alone is not proof of owning this partner tenant.
    const ownsPartner =
        user.owned_partner_tenant != null &&
        user.owned_partner_tenant.id !== PLATFORM_TENANT_ID &&
        user.owned_partner_tenant.id === user.tenant_id;
    if (!user.email_verified && !ownsPartner) {
        const delivery = await sendUserEmailVerification(user, extractClientIP(req)).catch(() => {
            console.warn('[login] unable to issue verification email');
            return 'failed';
        });
        return NextResponse.json({ error: 'email_not_verified', delivery }, { status: 403 });
    }

    // Best-effort last_login_at + last_login_ip touch (W5 D4: ip captured
    // from x-forwarded-for / x-real-ip set by host Caddy). Fire-and-forget
    // — failure here doesn't block the login response.
    const ip = extractClientIP(req);
    prisma.user
        .update({
            where: { id: user.id },
            data: { last_login_at: new Date(), last_login_ip: ip },
        })
        .catch((err) => {
            console.warn(`[login] last_login_at/ip update failed for ${user.id}:`, err);
        });

    // A concurrent password change must invalidate this login too.
    const sessionToken = await signSession(user.id, user.session_token_version);
    const apiKey = user.keys[0]?.newapi_token_value ?? null;

    const res = NextResponse.json({
        user: {
            id: user.id,
            email: user.email,
            nickname: user.nickname,
            email_verified: user.email_verified,
            locale: user.locale,
            status: user.status,
            newapi_user_id: user.newapi_user_id,
            newapi_username: user.newapi_username,
        },
        apiKey,
    });
    setSessionCookie(res, sessionToken, req);
    return res;
}
