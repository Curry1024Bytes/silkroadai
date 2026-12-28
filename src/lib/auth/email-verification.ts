import 'server-only';

import { createHash, randomBytes } from 'node:crypto';
import type { PendingCustomerRegistration, Prisma, Tenant } from '@prisma/client';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { VERIFICATION_COOLDOWN_MINUTES, VERIFICATION_TTL_MINUTES } from './email-verification-policy';
import { prisma } from '@/lib/db';
import { sendVerificationEmail } from '@/lib/email/send';
import { getBoundPartnerOrigin } from '@/lib/tenant/checkout';
import { normalizeHost } from '@/lib/tenant/resolve';
import { getAppUrl } from '@/lib/url/app-url';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const COOLDOWN_MS = VERIFICATION_COOLDOWN_MINUTES * MINUTE_MS;
const PER_IP_LIMIT = 10;

export function hashEmailVerificationToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
}

// An unbound hostname can resolve to the platform fallback. Never treat that
// fallback as a valid destination for an activation or its session cookie.
export function registrationOrigin(host: string | null, tenant: Tenant): string | undefined {
    if (!tenant.signup_enabled || tenant.status !== 'active') return undefined;
    if (tenant.id !== PLATFORM_TENANT_ID) return getBoundPartnerOrigin(host, tenant);
    const origin = new URL(getAppUrl());
    const domain = normalizeHost(host);
    if (domain !== origin.hostname && domain !== 'www.' + origin.hostname) return undefined;
    return origin.origin;
}

type Tx = Prisma.TransactionClient;
type Token = { token_hash: string; expires_at: Date };
type Undo = (tx: Tx) => Promise<unknown>;
type Delivery = 'sent' | 'cooldown' | 'rate_limited' | 'failed';

// Reserve the quota and persist the token together. SMTP is deliberately
// outside the transaction; compensation only touches the exact token issued.
async function issueVerification(
    email: string,
    ip: string | null,
    origin: string,
    prepare: (tx: Tx, token: Token, now: Date) => Promise<Undo | null>,
): Promise<Delivery> {
    const ipHash = hashEmailVerificationToken('ip:' + (ip ?? 'unknown'));
    const emailHash = hashEmailVerificationToken('email:' + email);
    const raw = randomBytes(32).toString('hex');
    const reservation = await prisma.$transaction(async (tx) => {
        // Separate lock namespaces and fixed ordering across all send paths.
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(7101, hashtext(${ipHash}))`;
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(7102, hashtext(${emailHash}))`;
        const now = new Date();
        const cutoff = new Date(now.getTime() - HOUR_MS);
        await tx.verificationMailEvent.deleteMany({ where: { sent_at: { lte: cutoff } } });
        const recent = await tx.verificationMailEvent.findFirst({
            where: { email_hash: emailHash, sent_at: { gt: new Date(now.getTime() - COOLDOWN_MS) } },
            select: { id: true },
        });
        if (recent) return 'cooldown' as const;
        const count = await tx.verificationMailEvent.count({
            where: { ip_hash: ipHash, sent_at: { gt: cutoff } },
        });
        if (count >= PER_IP_LIMIT) return 'rate_limited' as const;

        const undo = await prepare(
            tx,
            {
                token_hash: hashEmailVerificationToken(raw),
                expires_at: new Date(now.getTime() + VERIFICATION_TTL_MINUTES * MINUTE_MS),
            },
            now,
        );
        if (!undo) return 'cooldown' as const;
        const event = await tx.verificationMailEvent.create({
            data: { ip_hash: ipHash, email_hash: emailHash, sent_at: now },
            select: { id: true },
        });
        return { id: event.id, undo };
    });
    if (typeof reservation === 'string') return reservation;

    try {
        const result = await sendVerificationEmail({
            to: email,
            verifyUrl: `${origin}/verify-email?token=${raw}`,
            expiresInMinutes: VERIFICATION_TTL_MINUTES,
        });
        if (result?.accepted.length) return 'sent';
    } catch {
        // The mailer reports transport errors. Never log email addresses or URLs here.
    }
    console.warn('[email-verification] delivery failed; releasing reservation');
    await prisma.$transaction(async (tx) => {
        await reservation.undo(tx);
        await tx.verificationMailEvent.deleteMany({ where: { id: reservation.id } });
    });
    return 'failed';
}

export function startPendingRegistration(
    data: Omit<Prisma.PendingCustomerRegistrationUncheckedCreateInput, 'token_hash' | 'expires_at'>,
    origin: string,
) {
    return issueVerification(data.email, data.signup_ip ?? null, origin, async (tx, token, now) => {
        const pending = await tx.pendingCustomerRegistration.create({
            data: { ...data, ...token, verification_sent_at: now },
        });
        return (db) =>
            db.pendingCustomerRegistration.deleteMany({
                where: { id: pending.id, token_hash: token.token_hash },
            });
    });
}

export function resendPendingVerification(pending: PendingCustomerRegistration, origin: string, ip: string | null) {
    return issueVerification(pending.email, ip, origin, async (tx, token, now) => {
        if (pending.verification_sent_at.getTime() > now.getTime() - COOLDOWN_MS) return null;
        const updated = await tx.pendingCustomerRegistration.updateMany({
            where: { id: pending.id, token_hash: pending.token_hash, expires_at: { gt: now } },
            data: { ...token, verification_sent_at: now },
        });
        if (updated.count !== 1) return null;
        return (db) =>
            db.pendingCustomerRegistration.updateMany({
                where: { id: pending.id, token_hash: token.token_hash },
                data: {
                    token_hash: pending.token_hash,
                    expires_at: pending.expires_at,
                    verification_sent_at: pending.verification_sent_at,
                },
            });
    });
}

export function sendUserEmailVerification(user: { id: string; email: string }, ip: string | null) {
    return issueVerification(user.email, ip, getAppUrl(), async (tx, token, now) => {
        // Respect links issued by the previous version before the event ledger existed.
        const recent = await tx.emailVerificationToken.findFirst({
            where: {
                user_id: user.id,
                used_at: null,
                expires_at: { gt: now },
                created_at: { gt: new Date(now.getTime() - COOLDOWN_MS) },
            },
            select: { id: true },
        });
        if (recent) return null;
        await tx.emailVerificationToken.create({ data: { user_id: user.id, ...token } });
        return (db) =>
            db.emailVerificationToken.deleteMany({
                where: { user_id: user.id, token_hash: token.token_hash, used_at: null },
            });
    });
}
