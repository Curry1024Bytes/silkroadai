import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { extractClientIP } from '@/lib/auth/extract-ip';
import { getBoundPartnerOrigin } from '@/lib/tenant/checkout';
import { resolveTenantByHost } from '@/lib/tenant/resolve';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import {
    registrationOrigin,
    resendPendingVerification,
    sendUserEmailVerification,
} from '@/lib/auth/email-verification';

export const runtime = 'nodejs';

const ResendVerificationSchema = z.object({
    email: z
        .string()
        .email()
        .max(255)
        .transform((s) => s.trim().toLowerCase()),
});

export async function POST(req: NextRequest) {
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
    }

    const parsed = ResendVerificationSchema.safeParse(body);
    if (!parsed.success) {
        return NextResponse.json(
            { error: 'invalid_input', issues: parsed.error.flatten().fieldErrors },
            { status: 400 },
        );
    }
    const { email } = parsed.data;
    const host = req.headers.get('host');
    const tenant = await resolveTenantByHost(host, true);

    const user = await prisma.user.findUnique({
        where: { email },
        select: { id: true, email: true, email_verified_at: true, status: true, tenant_id: true },
    });
    try {
        if (user) {
            const allowed =
                tenant.id === PLATFORM_TENANT_ID ||
                (user.tenant_id === tenant.id && getBoundPartnerOrigin(host, tenant));
            if (allowed && user.status === 'active' && user.email_verified_at === null) {
                await sendUserEmailVerification(user, extractClientIP(req));
            }
        } else {
            const origin = registrationOrigin(host, tenant);
            const pending = origin ? await prisma.pendingCustomerRegistration.findUnique({ where: { email } }) : null;
            if (origin && pending && pending.tenant_id === tenant.id && pending.expires_at > new Date()) {
                await resendPendingVerification(pending, origin, extractClientIP(req));
            }
        }
    } catch {
        console.warn('[resend-verification] unable to issue verification');
    }
    // Same response for missing, verified, disabled, wrong-tenant, throttled
    // and pending addresses. The UI acknowledges the request, not delivery.
    return NextResponse.json({ ok: true });
}
