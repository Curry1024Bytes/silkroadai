import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { verifySessionWithExpiry } from '@/lib/auth/jwt';
import { getToonflowConfig, isStudioAccount } from './access';

export const STUDIO_SESSION_SECONDS = 2 * 60 * 60;
const TICKET_MS = 60_000;
const OPAQUE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const randomToken = () => randomBytes(32).toString('base64url');
const userSelect = { status: true, tenant_id: true, session_token_version: true } as const;

async function portalGrantIdentity(cookie: string) {
    const session = await verifySessionWithExpiry(cookie);
    if (!session || !getToonflowConfig()?.allowedAccounts.has(session.userId)) return null;
    return {
        portal_session_hash: hash(cookie),
        user_id: session.userId,
        token_version: session.tokenVersion,
        portal_expires_at: session.expiresAt,
    };
}

export async function issueLaunchTicket(userId: string, tokenVersion: number, portalCookie: string) {
    const identity = await portalGrantIdentity(portalCookie);
    if (!identity || identity.user_id !== userId || identity.token_version !== tokenVersion) return null;
    const now = new Date();
    const ticket = randomToken();
    const launch = {
        ticket_hash: hash(ticket),
        ticket_expires_at: new Date(Math.min(now.getTime() + TICKET_MS, identity.portal_expires_at.getTime())),
    };
    // Prune the customer's expired records when they next open the studio.
    await prisma.toonflowGrant.deleteMany({ where: { user_id: userId, portal_expires_at: { lte: now } } });
    const grant = await prisma.toonflowGrant.upsert({
        where: { portal_session_hash: identity.portal_session_hash },
        create: { ...identity, ...launch },
        update: launch,
        select: { revoked_at: true },
    });
    return grant.revoked_at ? null : ticket;
}

export async function exchangeLaunchTicket(userId: string, ticket: string) {
    if (!OPAQUE_TOKEN.test(ticket)) return null;
    const now = new Date();
    const ticketHash = hash(ticket);
    const grant = await prisma.toonflowGrant.findUnique({
        where: { ticket_hash: ticketHash },
        select: { user_id: true, token_version: true, portal_expires_at: true },
    });
    if (!grant || grant.user_id !== userId) return null;

    const session = randomToken();
    const expiresAt = new Date(
        Math.min(now.getTime() + STUDIO_SESSION_SECONDS * 1000, grant.portal_expires_at.getTime()),
    );
    // Recheck the bound account and consume the ticket in a single write.
    const consumed = await prisma.toonflowGrant.updateMany({
        where: {
            ticket_hash: ticketHash,
            ticket_expires_at: { gt: now },
            portal_expires_at: { gt: now },
            user_id: userId,
            revoked_at: null,
            user: {
                status: 'active',
                session_token_version: grant.token_version,
                OR: [{ tenant_id: null }, { tenant_id: PLATFORM_TENANT_ID }],
            },
        },
        data: {
            ticket_hash: null,
            ticket_expires_at: null,
            studio_session_hash: hash(session),
            studio_expires_at: expiresAt,
        },
    });
    return consumed.count === 1 ? { session, expiresAt } : null;
}

export async function authorizeStudioSession(userId: string, session: string) {
    if (!OPAQUE_TOKEN.test(session)) return false;
    const now = new Date();
    const grant = await prisma.toonflowGrant.findUnique({
        where: { studio_session_hash: hash(session) },
        select: {
            user_id: true,
            revoked_at: true,
            studio_expires_at: true,
            token_version: true,
            user: { select: userSelect },
        },
    });
    return Boolean(
        grant &&
        grant.user_id === userId &&
        !grant.revoked_at &&
        grant.studio_expires_at &&
        grant.studio_expires_at > now &&
        isStudioAccount(grant.user) &&
        grant.user.session_token_version === grant.token_version,
    );
}

export async function revokeStudioGrant(portalCookie: string) {
    const identity = await portalGrantIdentity(portalCookie);
    if (!identity) return;
    // Keep a tombstone until the Portal session expires so a launch request
    // already in flight cannot recreate access after logout completes.
    const revoked = {
        revoked_at: new Date(),
        ticket_hash: null,
        ticket_expires_at: null,
        studio_session_hash: null,
        studio_expires_at: null,
    };
    try {
        await prisma.toonflowGrant.upsert({
            where: { portal_session_hash: identity.portal_session_hash },
            create: { ...identity, ...revoked },
            update: revoked,
        });
    } catch (error) {
        // Deleting the Portal user cascades every grant.
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'P2003')) throw error;
    }
}
