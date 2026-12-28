import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { compare, hash } from 'bcryptjs';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { registrationOrigin, startPendingRegistration } from '@/lib/auth/email-verification';
import { extractClientIP } from '@/lib/auth/extract-ip';
import { resolveInviteCode } from '@/lib/reseller/register-helper';
import { record as recordAnalytics } from '@/lib/analytics/recorder';
import { normalizeHost, resolveTenantByHost } from '@/lib/tenant/resolve';
import { getDefaultCustomerTierGroup } from '@/lib/partner/tiers';
import { verifyTurnstileToken } from '@/lib/auth/turnstile';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';

// bcrypt + prisma adapter-pg are Node-native; do not put this route on Edge.
export const runtime = 'nodejs';

const BCRYPT_ROUNDS = 12;

const RegisterSchema = z.object({
    email: z
        .string()
        .email()
        .max(254)
        .transform((s) => s.trim().toLowerCase()),
    password: z.string().min(8).max(128),
    nickname: z.string().trim().max(64).optional(),
    invite_code: z
        .string()
        .max(64)
        .optional()
        .transform((s) => {
            if (!s) return undefined;
            const trimmed = s.trim();
            return trimmed.length > 0 ? trimmed : undefined;
        }),
    // Blank values are tolerated so a stale form bundle can submit to a
    // partner site, where human verification is intentionally not required.
    human_token: z
        .string()
        .max(2_048)
        .optional()
        .transform((token) => token?.trim() || undefined),
});

export async function POST(req: NextRequest) {
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
    }

    const parsed = RegisterSchema.safeParse(body);
    if (!parsed.success) {
        return NextResponse.json(
            { error: 'validation_failed', issues: parsed.error.flatten().fieldErrors },
            { status: 400 },
        );
    }
    const { email, password, nickname, invite_code, human_token } = parsed.data;

    const host = req.headers.get('host');
    const tenant = await resolveTenantByHost(host, true);
    const origin = registrationOrigin(host, tenant);
    if (!origin) {
        return NextResponse.json(
            { error: 'signup_disabled', message: '该站点暂未开放自助注册,请联系客服。' },
            { status: 403 },
        );
    }

    const requiresHumanVerification = tenant.id === PLATFORM_TENANT_ID;
    if (requiresHumanVerification) {
        if (!human_token) {
            return NextResponse.json({ error: 'human_verification_failed' }, { status: 400 });
        }
        const captcha = await verifyTurnstileToken(human_token, extractClientIP(req), normalizeHost(host));
        if (!captcha.ok) {
            if (captcha.reason === 'not_configured' || captcha.reason === 'unavailable') {
                return NextResponse.json({ error: 'human_verification_unavailable' }, { status: 503 });
            }
            return NextResponse.json({ error: 'human_verification_failed' }, { status: 400 });
        }
    }

    const now = new Date();
    const resolved = await resolveInviteCode({ typedCode: invite_code, registeringEmail: email, now });
    if (resolved.kind === 'invalid') {
        return NextResponse.json(
            { error: 'invalid_invite_code', message: '邀请码无效。可清空后继续注册。' },
            { status: 400 },
        );
    }
    if (resolved.kind === 'self_invite_rejected') {
        await recordAnalytics({
            userId: null,
            eventType: 'reseller_self_invite_rejected',
            properties: { reseller_id: resolved.resellerUserId, registering_email_lower: email },
        });
        return NextResponse.json(
            { error: 'invalid_invite_code', message: '不能使用自己的邀请码注册' },
            { status: 400 },
        );
    }

    const existingUser = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (existingUser) return NextResponse.json({ error: 'email_already_registered' }, { status: 409 });

    // Expired pending rows carry only a bcrypt password hash; opportunistically
    // remove them whenever registration traffic arrives.
    await prisma.pendingCustomerRegistration.deleteMany({ where: { expires_at: { lte: now } } });
    const pending = await prisma.pendingCustomerRegistration.findUnique({
        where: { email },
        select: { tenant_id: true, password_hash: true },
    });
    if (pending) {
        // Do not invite a second applicant to activate another person's password.
        if (pending.tenant_id !== tenant.id || !(await compare(password, pending.password_hash))) {
            return NextResponse.json({ error: 'registration_pending_conflict' }, { status: 409 });
        }
        return NextResponse.json({ verification_required: true, email, already_pending: true });
    }

    const signupIp = extractClientIP(req);
    let defaultGroup;
    try {
        defaultGroup = await getDefaultCustomerTierGroup(tenant.id);
    } catch (err) {
        console.error(`[register] default channel group unavailable for tenant ${tenant.id}:`, err);
        return NextResponse.json(
            { error: 'default_tier_unavailable', message: 'Account provisioning is temporarily unavailable' },
            { status: 503 },
        );
    }
    if (!defaultGroup) {
        return NextResponse.json(
            { error: 'signup_unavailable', message: '该站点暂未开放注册,请联系客服。' },
            { status: 403 },
        );
    }

    const password_hash = await hash(password, BCRYPT_ROUNDS);
    const signupUa = req.headers.get('user-agent')?.slice(0, 500) ?? null;

    try {
        const result = await startPendingRegistration(
            {
                email,
                password_hash,
                nickname: nickname || null,
                tenant_id: tenant.id,
                signup_ip: signupIp,
                signup_ua: signupUa,
                invite_code: resolved.kind === 'env_invite_code' ? resolved.invite_code : null,
                inviter_code_id: resolved.kind === 'reseller' ? resolved.inviter_code_id : null,
                inviter_reseller_id: resolved.kind === 'reseller' ? resolved.inviter_reseller_id : null,
                attribution_expires_at: resolved.kind === 'reseller' ? resolved.attribution_expires_at : null,
            },
            origin,
        );
        if (result === 'failed') return NextResponse.json({ error: 'verification_delivery_failed' }, { status: 503 });
        if (result !== 'sent') return NextResponse.json({ error: 'registration_rate_limited' }, { status: 429 });
    } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            return NextResponse.json({ error: 'registration_pending_conflict' }, { status: 409 });
        }
        console.error('[register] unable to start email verification');
        return NextResponse.json({ error: 'registration_unavailable' }, { status: 503 });
    }

    return NextResponse.json({ verification_required: true, email });
}
