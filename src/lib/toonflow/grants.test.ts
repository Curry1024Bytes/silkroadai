import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import {
    authenticateStudioSession,
    exchangeLaunchTicket,
    resolveActiveStudioAccount,
    issueLaunchTicket,
} from './grants';

const db = vi.hoisted(() => ({
    user: { findUnique: vi.fn() },
    tenant: { findUnique: vi.fn() },
    toonflowGrant: {
        findUnique: vi.fn(),
        findFirst: vi.fn(),
        updateMany: vi.fn(),
        upsert: vi.fn(),
        deleteMany: vi.fn(),
    },
    verifySession: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ prisma: db }));
vi.mock('@/lib/auth/jwt', () => ({ verifySessionWithExpiry: db.verifySession }));

const userId = '0a8cc131-181e-43a0-835c-1f725a4f248a';
const tenantId = '5cd7de91-85a5-4f18-a4cd-7ef85461316c';
const partnerOrigin = 'https://partner.example.org';
const platformOrigin = 'https://portal.test';
const credential = 's'.repeat(43);
const partner = {
    id: tenantId,
    status: 'active',
    brand_name: 'Partner',
    primary_domain: 'partner.example.org',
    domains: ['partner.example.org'],
    partner_owner_id: userId,
    toonflow_enabled: true,
    toonflow_customer_enabled: true,
};
const platform = { ...partner, id: PLATFORM_TENANT_ID, brand_name: 'LLmRoute', toonflow_enabled: false };
const partnerUser = {
    id: userId,
    email: 'studio@example.com',
    nickname: null,
    status: 'active',
    role: 'customer',
    tenant_id: tenantId,
    tenant: partner,
    session_token_version: 1,
};

function grant(user = partnerUser, tenant_id = tenantId, portal_origin: string | null = partnerOrigin) {
    return {
        user_id: userId,
        user,
        tenant_id,
        portal_origin,
        revoked_at: null,
        token_version: 1,
        portal_expires_at: new Date(Date.now() + 120_000),
        studio_expires_at: new Date(Date.now() + 60_000),
    };
}

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('PORTAL_FLAVOR', '');
    vi.stubEnv('PORTAL_HOST_ONLY_COOKIES', 'true');
    vi.stubEnv('BRAND_COOKIE_DOMAIN', '.portal.test');
    vi.stubEnv('TOONFLOW_ENABLED', 'true');
    vi.stubEnv('TOONFLOW_PORTAL_ORIGIN', platformOrigin);
    vi.stubEnv('TOONFLOW_BASE_DOMAIN', 'studio.portal.test');
    vi.stubEnv('TOONFLOW_ACCOUNTS', tenantId + ':' + userId);
    vi.stubEnv('TOONFLOW_GATEWAY_SECRET', 'a4'.repeat(32));
    db.user.findUnique.mockResolvedValue(partnerUser);
    db.toonflowGrant.findUnique.mockResolvedValue(grant());
    db.toonflowGrant.findFirst.mockResolvedValue({ user_id: userId });
    db.toonflowGrant.updateMany.mockResolvedValue({ count: 1 });
    db.toonflowGrant.upsert.mockResolvedValue({ revoked_at: null, tenant_id: tenantId, portal_origin: partnerOrigin });
    db.verifySession.mockResolvedValue({ userId, tokenVersion: 1, expiresAt: new Date(Date.now() + 120_000) });
});

afterEach(() => vi.unstubAllEnvs());

describe('Studio tenant-bound grants', () => {
    it('issues a ticket only for the provisioned tenant and its current primary origin', async () => {
        expect(await issueLaunchTicket(userId, 1, credential, platformOrigin)).toBeNull();
        expect(db.toonflowGrant.upsert).not.toHaveBeenCalled();
        expect(await issueLaunchTicket(userId, 1, credential, partnerOrigin)).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(db.toonflowGrant.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({ tenant_id: tenantId, portal_origin: partnerOrigin }),
            }),
        );
    });

    it('exchanges a one-time ticket only from its bound partner origin', async () => {
        expect(await exchangeLaunchTicket(userId, credential, platformOrigin)).toBeNull();
        expect(db.toonflowGrant.updateMany).not.toHaveBeenCalled();
        expect(await exchangeLaunchTicket(userId, credential, partnerOrigin)).not.toBeNull();
        expect(db.toonflowGrant.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    tenant_id: tenantId,
                    portal_origin: partnerOrigin,
                    revoked_at: null,
                    user: expect.objectContaining({ tenant_id: tenantId, session_token_version: 1 }),
                }),
            }),
        );
    });

    it('rejects old grants if the account changes tenant even if the new tenant is provisioned', async () => {
        const moved = { ...partnerUser, tenant: platform, tenant_id: PLATFORM_TENANT_ID };
        vi.stubEnv('TOONFLOW_ACCOUNTS', userId);
        db.toonflowGrant.findUnique.mockResolvedValueOnce(grant(moved));
        expect(await authenticateStudioSession(userId, credential)).toBeNull();
        db.toonflowGrant.findUnique.mockResolvedValueOnce(grant(moved));
        expect(await exchangeLaunchTicket(userId, credential, platformOrigin)).toBeNull();
    });

    it('rejects old grants after tenant domain or entitlement changes', async () => {
        const changed = { ...partner, primary_domain: 'new.example.org', domains: ['new.example.org'] };
        db.toonflowGrant.findUnique.mockResolvedValueOnce(grant({ ...partnerUser, tenant: changed }));
        expect(await authenticateStudioSession(userId, credential)).toBeNull();
        db.toonflowGrant.findUnique.mockResolvedValueOnce(
            grant({ ...partnerUser, tenant: { ...partner, toonflow_enabled: false } }),
        );
        expect(await authenticateStudioSession(userId, credential)).toBeNull();
        db.toonflowGrant.findUnique.mockResolvedValueOnce(
            grant({ ...partnerUser, tenant: { ...partner, toonflow_customer_enabled: false } }),
        );
        expect(await authenticateStudioSession(userId, credential)).toBeNull();
    });

    it('honors legacy platform grants and refuses unbound partner grants', async () => {
        const platformUser = { ...partnerUser, tenant_id: PLATFORM_TENANT_ID, tenant: platform };
        vi.stubEnv('TOONFLOW_ACCOUNTS', userId);
        db.toonflowGrant.findUnique.mockResolvedValueOnce(grant(platformUser, PLATFORM_TENANT_ID, null));
        expect((await authenticateStudioSession(userId, credential))?.portalOrigin).toBe(platformOrigin);

        vi.stubEnv('TOONFLOW_ACCOUNTS', tenantId + ':' + userId);
        db.toonflowGrant.findUnique.mockResolvedValueOnce(grant(partnerUser, tenantId, null));
        expect(await authenticateStudioSession(userId, credential)).toBeNull();
    });

    it('resolves a model service identity only with an unrevoked, unexpired bound grant', async () => {
        expect(await resolveActiveStudioAccount(userId)).toEqual({ id: userId, tenant_id: tenantId });
        expect(db.toonflowGrant.findFirst).toHaveBeenCalledWith({
            where: expect.objectContaining({
                user_id: userId,
                tenant_id: tenantId,
                token_version: 1,
                revoked_at: null,
                studio_session_hash: { not: null },
                studio_expires_at: { gt: expect.any(Date) },
                portal_expires_at: { gt: expect.any(Date) },
                OR: [{ portal_origin: partnerOrigin }],
            }),
            select: { user_id: true },
        });
        db.toonflowGrant.findFirst.mockResolvedValueOnce(null);
        expect(await resolveActiveStudioAccount(userId)).toBeNull();
        db.user.findUnique.mockResolvedValueOnce({ ...partnerUser, tenant: { ...partner, status: 'suspended' } });
        expect(await resolveActiveStudioAccount(userId)).toBeNull();
    });
});
