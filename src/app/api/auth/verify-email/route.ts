import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { signSession } from '@/lib/auth/jwt';
import { resolveTenantByHost } from '@/lib/tenant/resolve';
import { setSessionCookie } from '@/lib/auth/session';
import { hashEmailVerificationToken, registrationOrigin } from '@/lib/auth/email-verification';
import { record as recordAnalytics } from '@/lib/analytics/recorder';
import { checkIpThrottleAndFlag } from '@/lib/reseller/register-helper';
import { enqueueCustomerProvisioningJob } from '@/lib/auth/customer-provisioning-queue';
import { withCustomerKeyMutation } from '@/lib/newapi/customer-key-mutation';
import { getDefaultCustomerTierGroup } from '@/lib/partner/tiers';
import { isPartnerTenant } from '@/lib/partner/group';

export const runtime = 'nodejs';

const VerifyEmailSchema = z.object({ token: z.string().regex(/^[a-f0-9]{64}$/, 'token must be 64-char hex') });

export async function POST(req: NextRequest) {
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
    }

    const parsed = VerifyEmailSchema.safeParse(body);
    if (!parsed.success) {
        return NextResponse.json(
            { error: 'invalid_input', issues: parsed.error.flatten().fieldErrors },
            { status: 400 },
        );
    }
    const tokenHash = hashEmailVerificationToken(parsed.data.token);
    const now = new Date();

    const pending = await prisma.pendingCustomerRegistration.findUnique({
        where: { token_hash: tokenHash },
    });
    if (pending) {
        if (pending.expires_at <= now) {
            return NextResponse.json({ error: 'invalid_or_expired_token' }, { status: 400 });
        }

        const host = req.headers.get('host');
        const tenant = await resolveTenantByHost(host, true);
        if (pending.tenant_id !== tenant.id || !registrationOrigin(host, tenant)) {
            return NextResponse.json({ error: 'invalid_or_expired_token' }, { status: 400 });
        }

        const defaultGroup = await getDefaultCustomerTierGroup(pending.tenant_id).catch(() => null);
        if (!defaultGroup) {
            return NextResponse.json({ error: 'registration_unavailable' }, { status: 503 });
        }

        let activated: {
            user: {
                id: string;
                email: string;
                nickname: string | null;
                email_verified: boolean;
                locale: string;
                status: string;
                created_at: Date;
                session_token_version: number;
            };
            job: { id: string; status: string };
        } | null;
        try {
            activated = await withCustomerKeyMutation(
                {
                    tenantId: defaultGroup.tenant_id ?? pending.tenant_id,
                    tierKey: defaultGroup.key,
                    newapiGroup: defaultGroup.newapi_group,
                    requireDefault: !isPartnerTenant(pending.tenant_id),
                },
                async (tx) => {
                    const claimed = await tx.pendingCustomerRegistration.deleteMany({
                        where: { id: pending.id, token_hash: tokenHash, expires_at: { gt: new Date() } },
                    });
                    if (claimed.count !== 1) return null;

                    const user = await tx.user.create({
                        data: {
                            email: pending.email,
                            password_hash: pending.password_hash,
                            nickname: pending.nickname,
                            tenant_id: pending.tenant_id,
                            email_verified: true,
                            email_verified_at: now,
                            signup_ip: pending.signup_ip,
                            signup_ua: pending.signup_ua,
                            invite_code: pending.invite_code,
                            inviter_code_id: pending.inviter_code_id,
                            inviter_reseller_id: pending.inviter_reseller_id,
                            attribution_expires_at: pending.attribution_expires_at,
                        },
                        select: {
                            id: true,
                            email: true,
                            nickname: true,
                            email_verified: true,
                            locale: true,
                            status: true,
                            created_at: true,
                            session_token_version: true,
                        },
                    });
                    const job = await enqueueCustomerProvisioningJob(tx, {
                        userId: user.id,
                        email: user.email,
                        tierKey: defaultGroup.key,
                        newapiGroup: defaultGroup.newapi_group,
                        initialQuota: 0,
                    });
                    return { user, job };
                },
            );
        } catch (err) {
            if (
                err instanceof Prisma.PrismaClientKnownRequestError &&
                err.code === 'P2002' &&
                (await prisma.user.findUnique({ where: { email: pending.email }, select: { id: true } }))
            ) {
                // An OAuth signup may have won the race while this pending
                // registration waited for email verification. Do not retain
                // the redundant pending password hash.
                await prisma.pendingCustomerRegistration.deleteMany({
                    where: { id: pending.id, token_hash: tokenHash },
                });
                return NextResponse.json({ error: 'email_already_registered' }, { status: 409 });
            }
            console.error('[verify-email] account activation transaction failed');
            return NextResponse.json({ error: 'registration_unavailable' }, { status: 503 });
        }
        if (!activated) return NextResponse.json({ error: 'invalid_or_expired_token' }, { status: 400 });

        if (pending.inviter_code_id && pending.inviter_reseller_id) {
            try {
                await recordAnalytics({
                    userId: activated.user.id,
                    eventType: 'reseller_attribution_assigned',
                    properties: {
                        reseller_id: pending.inviter_reseller_id,
                        inviter_code_id: pending.inviter_code_id,
                        attribution_expires_at: pending.attribution_expires_at?.toISOString() ?? null,
                        signup_ip: pending.signup_ip,
                    },
                });
                await checkIpThrottleAndFlag({
                    signup_ip: pending.signup_ip,
                    inviter_code_id: pending.inviter_code_id,
                    inviter_reseller_id: pending.inviter_reseller_id,
                    new_user_id: activated.user.id,
                    now,
                });
            } catch (err) {
                console.warn(`[verify-email] reseller attribution audit failed for ${activated.user.id}:`, err);
            }
        }

        const sessionToken = await signSession(activated.user.id, activated.user.session_token_version);
        const response = NextResponse.json({
            ok: true,
            activated: true,
            user: {
                id: activated.user.id,
                email: activated.user.email,
                nickname: activated.user.nickname,
                email_verified: activated.user.email_verified,
                locale: activated.user.locale,
                status: activated.user.status,
                created_at: activated.user.created_at,
            },
            provisioning: { status: activated.job.status },
        });
        setSessionCookie(response, sessionToken, req);
        return response;
    }

    // Legacy accounts already have User rows and EmailVerificationToken rows.
    // Their verification still works, but the new registration path above
    // creates a User only after proof of mailbox ownership.
    const tokenRow = await prisma.emailVerificationToken.findUnique({
        where: { token_hash: tokenHash },
        select: { id: true, user_id: true, used_at: true, expires_at: true },
    });
    if (!tokenRow || tokenRow.used_at !== null || tokenRow.expires_at <= now) {
        return NextResponse.json({ error: 'invalid_or_expired_token' }, { status: 400 });
    }
    const verified = await prisma.$transaction(async (tx) => {
        const claimed = await tx.emailVerificationToken.updateMany({
            where: { id: tokenRow.id, used_at: null, expires_at: { gt: new Date() } },
            data: { used_at: now },
        });
        if (claimed.count !== 1) return false;
        await tx.user.update({
            where: { id: tokenRow.user_id },
            data: { email_verified: true, email_verified_at: now },
        });
        return true;
    });
    if (!verified) return NextResponse.json({ error: 'invalid_or_expired_token' }, { status: 400 });
    return NextResponse.json({ ok: true, activated: false });
}
