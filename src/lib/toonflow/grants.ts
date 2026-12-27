import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { prisma } from '@/lib/db';
import type { Prisma } from '@prisma/client';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { verifySessionWithExpiry } from '@/lib/auth/jwt';
import { getToonflowConfig, studioPortalOrigin, studioTenantId } from './access';

export const STUDIO_SESSION_SECONDS = 7 * 24 * 60 * 60;
export const STUDIO_SHELL_COOKIE = '__Host-llmroute_studio_shell';
export const STUDIO_SHELL_PENDING_COOKIE = '__Host-llmroute_studio_shell_pending';
const TICKET_MS = 60_000;
const OPAQUE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const randomToken = () => randomBytes(32).toString('base64url');

const tenantSelect = {
    id: true,
    status: true,
    brand_name: true,
    logo_url: true,
    primary_color: true,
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
    toonflow_disabled: true,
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
    shell_session_hash: true,
    shell_expires_at: true,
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
    if (!config || user.toonflow_disabled) return null;
    if (config.selfService) {
        const policy = await prisma.toonflowResourcePolicy.findUnique({
            where: { id: 'global' },
            select: { enabled: true },
        });
        if (!policy?.enabled) return null;
    } else if (config.accountTenants.get(user.id) !== tenantId) return null;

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
        toonflow_disabled: false,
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
    if (
        getToonflowConfig()?.selfService &&
        (!grant.shell_session_hash || !grant.shell_expires_at || grant.shell_expires_at <= now)
    )
        return null;
    return resolveGrantAccount(grant, userId, now);
}

export async function authorizeStudioSession(userId: string, session: string) {
    return Boolean(await authenticateStudioSession(userId, session));
}

export async function issueShellTicket(
    userId: string,
    tokenVersion: number,
    portalCookie: string,
    portalOrigin: string,
) {
    const config = getToonflowConfig();
    if (!config?.selfService) return null;
    const identity = await portalGrantIdentity(portalCookie);
    if (!identity || identity.user_id !== userId || identity.token_version !== tokenVersion) return null;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: userSelect });
    const account = user && (await resolveEntitledAccount(user));
    if (!account || account.portalOrigin !== portalOrigin || account.user.session_token_version !== tokenVersion)
        return null;
    const now = new Date();
    if (identity.portal_expires_at <= now) return null;
    const ticket = randomToken();
    const tenantId = account.tenant.id;
    return prisma.$transaction(async (tx) => {
        const grant = await tx.toonflowGrant.upsert({
            where: { portal_session_hash: identity.portal_session_hash },
            create: { ...identity, tenant_id: tenantId, portal_origin: portalOrigin },
            update: {},
            select: { revoked_at: true, tenant_id: true, portal_origin: true },
        });
        if (grant.revoked_at || grant.tenant_id !== tenantId || boundGrantOrigin(grant) !== portalOrigin) return null;
        await tx.toonflowLaunchTicket.deleteMany({
            where: { portal_session_hash: identity.portal_session_hash, expires_at: { lte: now } },
        });
        await tx.toonflowLaunchTicket.create({
            data: {
                ticket_hash: hash(ticket),
                portal_session_hash: identity.portal_session_hash,
                kind: 'shell',
                expires_at: new Date(Math.min(now.getTime() + TICKET_MS, identity.portal_expires_at.getTime())),
            },
        });
        return ticket;
    });
}

export async function authenticateShellSession(session: string) {
    if (!getToonflowConfig()?.selfService || !OPAQUE_TOKEN.test(session)) return null;
    const now = new Date();
    const grant = await prisma.toonflowGrant.findUnique({
        where: { shell_session_hash: hash(session) },
        select: { ...grantSelect, portal_session_hash: true, shell_expires_at: true },
    });
    if (!grant?.shell_expires_at || grant.shell_expires_at <= now) return null;
    const account = await resolveGrantAccount(grant, grant.user_id, now);
    return account ? { ...account, grant, sessionHash: hash(session) } : null;
}

export async function revokePriorShellSession(previous: string, next: string) {
    if (previous === next || !OPAQUE_TOKEN.test(previous)) return;
    await prisma.toonflowGrant.updateMany({
        where: { shell_session_hash: hash(previous) },
        data: { shell_session_hash: null, shell_expires_at: null, studio_session_hash: null, studio_expires_at: null },
    });
}

export async function exchangeSelfServiceTicket(
    kind: 'shell' | 'workspace',
    ticket: string,
    origin: string | null,
    userId?: string,
    tenantId?: string,
) {
    const config = getToonflowConfig();
    if (!config?.selfService || !OPAQUE_TOKEN.test(ticket) || !origin) return null;
    const now = new Date();
    const record = await prisma.toonflowLaunchTicket.findUnique({
        where: { ticket_hash: hash(ticket) },
        select: {
            kind: true,
            expires_at: true,
            portal_session_hash: true,
            grant: { select: { ...grantSelect, shell_expires_at: true } },
        },
    });
    if (!record || record.kind !== kind || record.expires_at <= now) return null;
    const grant = record.grant;
    const account = await resolveGrantAccount(grant, grant.user_id, now);
    if (
        !account ||
        (userId !== undefined && grant.user_id !== userId) ||
        (tenantId !== undefined && grant.tenant_id !== tenantId)
    )
        return null;
    if (
        kind === 'shell'
            ? origin !== account.portalOrigin
            : origin !== 'https://' + config.baseDomain || !grant.shell_expires_at || grant.shell_expires_at <= now
    )
        return null;
    const session = randomToken();
    const expiresAt = new Date(
        Math.min(
            now.getTime() + STUDIO_SESSION_SECONDS * 1000,
            grant.portal_expires_at.getTime(),
            kind === 'workspace' ? grant.shell_expires_at!.getTime() : Infinity,
        ),
    );
    return prisma.$transaction(async (tx) => {
        const consumed = await tx.toonflowLaunchTicket.deleteMany({
            where: {
                ticket_hash: hash(ticket),
                kind,
                expires_at: { gt: now },
                portal_session_hash: record.portal_session_hash,
            },
        });
        if (consumed.count !== 1) return null;
        const updated = await tx.toonflowGrant.updateMany({
            where: {
                portal_session_hash: record.portal_session_hash,
                tenant_id: grant.tenant_id,
                user_id: grant.user_id,
                portal_origin: grant.portal_origin,
                revoked_at: null,
                portal_expires_at: { gt: now },
                token_version: grant.token_version,
                user: entitledUserWhere(account),
                ...(kind === 'workspace' ? { shell_expires_at: { gt: now } } : {}),
            },
            data:
                kind === 'shell'
                    ? { shell_session_hash: hash(session), shell_expires_at: expiresAt }
                    : { studio_session_hash: hash(session), studio_expires_at: expiresAt },
        });
        return updated.count === 1 ? { session, expiresAt } : null;
    });
}

export async function issueWorkspaceTicket(session: string) {
    const account = await authenticateShellSession(session);
    if (!account) return null;
    const now = new Date();
    const ticket = randomToken();
    const grant = account.grant;
    await prisma.toonflowLaunchTicket.create({
        data: {
            ticket_hash: hash(ticket),
            portal_session_hash: grant.portal_session_hash,
            kind: 'workspace',
            expires_at: new Date(
                Math.min(
                    now.getTime() + TICKET_MS,
                    grant.shell_expires_at!.getTime(),
                    grant.portal_expires_at.getTime(),
                ),
            ),
        },
    });
    return ticket;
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
            ...(getToonflowConfig()?.selfService
                ? { shell_session_hash: { not: null }, shell_expires_at: { gt: now } }
                : {}),
            portal_expires_at: { gt: now },
            user: entitledUserWhere(account),
            OR: [
                { portal_origin: account.portalOrigin },
                ...(account.tenant.id === PLATFORM_TENANT_ID ? [{ portal_origin: null }] : []),
            ],
        },
        select: { user_id: true },
    });
    if (!grant) return null;
    return {
        id: user.id,
        tenant_id: user.tenant_id,
        ...(account.tenant.partner_owner_id === user.id && { forOwner: true }),
    };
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
        shell_session_hash: null,
        shell_expires_at: null,
    };
    const config = getToonflowConfig();
    const user = config?.selfService
        ? await prisma.user.findUnique({ where: { id: identity.user_id }, select: { tenant_id: true } })
        : null;
    const tenantId = user ? studioTenantId(user) : config?.accountTenants.get(identity.user_id);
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
