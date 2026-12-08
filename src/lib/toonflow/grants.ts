import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { prisma } from '@/lib/db';
import type { Prisma } from '@prisma/client';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { verifySessionWithExpiry } from '@/lib/auth/jwt';
import { getToonflowConfig, studioPortalOrigin, studioTenantId } from './access';

export const STUDIO_SESSION_SECONDS = 2 * 60 * 60;
const TICKET_MS = 60_000;
const OPAQUE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const randomToken = () => randomBytes(32).toString('base64url');

const tenantSelect = {
    id: true,
    status: true,
    brand_name: true,
    primary_domain: true,
    domains: true,
    partner_owner_id: true,
    toonflow_enabled: true,
    toonflow_customer_enabled: true,
} as const;
const userSelect = {
    id: true,
    email: true,
    nickname: true,
    status: true,
    role: true,
    tenant_id: true,
    session_token_version: true,
    tenant: { select: tenantSelect },
} as const;
const grantSelect = {
    user_id: true,
    tenant_id: true,
    portal_origin: true,
    revoked_at: true,
    portal_expires_at: true,
    studio_expires_at: true,
    token_version: true,
    user: { select: userSelect },
} as const;

type StudioUser = Prisma.UserGetPayload<{ select: typeof userSelect }>;
type StudioGrant = Prisma.ToonflowGrantGetPayload<{ select: typeof grantSelect }>;

async function portalGrantIdentity(cookie: string) {
    const session = await verifySessionWithExpiry(cookie);
    if (!session) return null;
    return {
        portal_session_hash: hash(cookie),
        user_id: session.userId,
        token_version: session.tokenVersion,
        portal_expires_at: session.expiresAt,
    };
}

async function resolveEntitledAccount(user: StudioUser) {
    const config = getToonflowConfig();
    const tenantId = studioTenantId(user);
    if (!config || config.accountTenants.get(user.id) !== tenantId) return null;

    const tenant =
        user.tenant ??
        (user.tenant_id === null
            ? await prisma.tenant.findUnique({ where: { id: PLATFORM_TENANT_ID }, select: tenantSelect })
            : null);
    const portalOrigin = tenant && studioPortalOrigin(user, tenant, config);
    if (!tenant || !portalOrigin) return null;
    return { user, tenant, portalOrigin };
}

type EntitledAccount = NonNullable<Awaited<ReturnType<typeof resolveEntitledAccount>>>;

function boundGrantOrigin(grant: Pick<StudioGrant, 'portal_origin' | 'tenant_id'>): string | undefined {
    // All grants issued before the tenant/origin migration belong to the platform.
    return (
        grant.portal_origin ?? (grant.tenant_id === PLATFORM_TENANT_ID ? getToonflowConfig()?.portalOrigin : undefined)
    );
}

async function resolveGrantAccount(grant: StudioGrant, userId: string, now: Date) {
    if (
        grant.user_id !== userId ||
        grant.revoked_at ||
        grant.portal_expires_at <= now ||
        grant.tenant_id !== studioTenantId(grant.user) ||
        grant.token_version !== grant.user.session_token_version
    ) {
        return null;
    }
    const account = await resolveEntitledAccount(grant.user);
    return account && boundGrantOrigin(grant) === account.portalOrigin ? account : null;
}

/** Bind the atomic ticket consume and service-grant lookup to the current identity. */
function entitledUserWhere(account: EntitledAccount): Prisma.UserWhereInput {
    const { user, tenant } = account;
    return {
        status: 'active',
        session_token_version: user.session_token_version,
        tenant_id: user.tenant_id,
        ...(user.tenant_id !== null
            ? {
                  tenant: {
                      status: 'active',
                      ...(tenant.id !== PLATFORM_TENANT_ID
                          ? {
                                toonflow_enabled: true,
                                primary_domain: tenant.primary_domain,
                                domains: { has: tenant.primary_domain! },
                            }
                          : {}),
                  },
              }
            : {}),
        ...(tenant.id !== PLATFORM_TENANT_ID
            ? {
                  OR: [
                      { role: 'staff', tenant: { partner_owner_id: user.id } },
                      { tenant: { toonflow_customer_enabled: true } },
                  ],
              }
            : {}),
    };
}

export async function issueLaunchTicket(
    userId: string,
    tokenVersion: number,
    portalCookie: string,
    portalOrigin: string,
) {
    const identity = await portalGrantIdentity(portalCookie);
    if (!identity || identity.user_id !== userId || identity.token_version !== tokenVersion) return null;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: userSelect });
    const account = user && (await resolveEntitledAccount(user));
    if (!account || account.portalOrigin !== portalOrigin || account.user.session_token_version !== tokenVersion) {
        return null;
    }

    const now = new Date();
    const ticket = randomToken();
    const launch = {
        ticket_hash: hash(ticket),
        ticket_expires_at: new Date(Math.min(now.getTime() + TICKET_MS, identity.portal_expires_at.getTime())),
    };
    // Prune the customer's expired records when they next open the studio.
    await prisma.toonflowGrant.deleteMany({ where: { user_id: userId, portal_expires_at: { lte: now } } });
    const tenantId = account.tenant.id;
    const grant = await prisma.toonflowGrant.upsert({
        where: { portal_session_hash: identity.portal_session_hash },
        create: { ...identity, ...launch, tenant_id: tenantId, portal_origin: portalOrigin },
        update: launch,
        select: { revoked_at: true, tenant_id: true, portal_origin: true },
    });
    return !grant.revoked_at && grant.tenant_id === tenantId && boundGrantOrigin(grant) === portalOrigin
        ? ticket
        : null;
}

export async function exchangeLaunchTicket(userId: string, ticket: string, portalOrigin: string | null) {
    if (!OPAQUE_TOKEN.test(ticket) || !portalOrigin) return null;
    const now = new Date();
    const ticketHash = hash(ticket);
    const grant = await prisma.toonflowGrant.findUnique({
        where: { ticket_hash: ticketHash },
        select: grantSelect,
    });
    const account = grant && (await resolveGrantAccount(grant, userId, now));
    if (!grant || !account || account.portalOrigin !== portalOrigin) return null;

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
            tenant_id: grant.tenant_id,
            portal_origin: grant.portal_origin,
            token_version: grant.token_version,
            revoked_at: null,
            user: entitledUserWhere(account),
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

export async function authenticateStudioSession(userId: string, session: string) {
    if (!OPAQUE_TOKEN.test(session)) return null;
    const now = new Date();
    const grant = await prisma.toonflowGrant.findUnique({
        where: { studio_session_hash: hash(session) },
        select: grantSelect,
    });
    if (!grant || !grant.studio_expires_at || grant.studio_expires_at <= now) return null;
    return resolveGrantAccount(grant, userId, now);
}

export async function authorizeStudioSession(userId: string, session: string) {
    return Boolean(await authenticateStudioSession(userId, session));
}

/** Confirm a currently active authenticated grant before accepting a new model request. */
export async function resolveActiveStudioAccount(userId: string) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: userSelect });
    const account = user && (await resolveEntitledAccount(user));
    if (!account || !user) return null;

    const now = new Date();
    const grant = await prisma.toonflowGrant.findFirst({
        where: {
            user_id: userId,
            tenant_id: account.tenant.id,
            token_version: user.session_token_version,
            revoked_at: null,
            studio_session_hash: { not: null },
            studio_expires_at: { gt: now },
            portal_expires_at: { gt: now },
            user: entitledUserWhere(account),
            OR: [
                { portal_origin: account.portalOrigin },
                ...(account.tenant.id === PLATFORM_TENANT_ID ? [{ portal_origin: null }] : []),
            ],
        },
        select: { user_id: true },
    });
    return grant ? { id: user.id, tenant_id: user.tenant_id } : null;
}

export async function revokeStudioGrant(portalCookie: string) {
    const identity = await portalGrantIdentity(portalCookie);
    if (!identity) return;
    const revoked = {
        revoked_at: new Date(),
        ticket_hash: null,
        ticket_expires_at: null,
        studio_session_hash: null,
        studio_expires_at: null,
    };
    const tenantId = getToonflowConfig()?.accountTenants.get(identity.user_id);
    if (!tenantId) {
        await prisma.toonflowGrant.updateMany({
            where: { portal_session_hash: identity.portal_session_hash },
            data: revoked,
        });
        return;
    }
    // Keep a tombstone until the Portal session expires so a launch request
    // already in flight cannot recreate access after logout completes.
    try {
        await prisma.toonflowGrant.upsert({
            where: { portal_session_hash: identity.portal_session_hash },
            create: { ...identity, ...revoked, tenant_id: tenantId },
            update: revoked,
        });
    } catch (error) {
        // Deleting the Portal user cascades every grant.
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'P2003')) throw error;
    }
}
