import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encrypt } from '@/lib/crypto';
import { partnerOwnerUserGroup } from '@/lib/partner/group';
import { resolvePartnerOwnerRelayIdentity } from '@/lib/partner/owner-identity';

const { auth, assignGroup, calls, db } = vi.hoisted(() => ({
    auth: { userId: 542, accessToken: 'internal-pat' },
    assignGroup: vi.fn(),
    calls: {
        addQuota: vi.fn(),
        createUser: vi.fn(),
        getUser: vi.fn(),
        issueCustomerAccessToken: vi.fn(),
        loginNewApiUser: vi.fn(),
        searchUser: vi.fn(),
    },
    db: {
        tenant: { findUnique: vi.fn() },
        user: { findUnique: vi.fn() },
        partnerOwnerRelayIdentity: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    },
}));
vi.mock('@/lib/db', () => ({ prisma: db }));
vi.mock('@/lib/auth/customer-provisioning-queue', () => ({
    withCustomerProvisioningMutex: (_id: string, work: () => Promise<unknown>) => work(),
}));
vi.mock('@/lib/billing/newapi-gate', () => ({ GATE_OPEN_QUOTA: 1_000_000_000 }));
vi.mock('@/lib/newapi/client', () => calls);
vi.mock('@/lib/partner/assign-group', () => ({ assignNewPartnerCustomer: assignGroup }));

const tenantId = '11111111-1111-4111-a111-111111111111';
const userId = '22222222-2222-4222-a222-222222222222';
const username = 'p-isolated';
const where = { tenant_id: tenantId };

function fixture() {
    return {
        ...where,
        username,
        password_ciphertext: encrypt('owner-secret'),
        newapi_user_id: null as number | null,
        access_token_ciphertext: null as string | null,
        pat_creation_started: false,
        verified_at: null as Date | null,
    };
}

beforeEach(() => {
    vi.resetAllMocks();
    db.tenant.findUnique.mockResolvedValue({
        status: 'active',
        partner_owner: { id: userId, status: 'active', role: 'staff', tenant_id: tenantId },
    });
    db.partnerOwnerRelayIdentity.findUnique.mockResolvedValue(null);
    db.user.findUnique.mockResolvedValue(null);
});

describe('resolvePartnerOwnerRelayIdentity', () => {
    it('keeps ordinary customers and disabled owners out of the internal account', async () => {
        await expect(resolvePartnerOwnerRelayIdentity(tenantId, 'different-customer')).resolves.toBeNull();
        db.tenant.findUnique.mockResolvedValue({
            status: 'suspended',
            partner_owner: { id: userId, status: 'active', role: 'staff', tenant_id: tenantId },
        });
        await expect(resolvePartnerOwnerRelayIdentity(tenantId, userId)).rejects.toMatchObject({ status: 403 });
        expect(db.partnerOwnerRelayIdentity.findUnique).not.toHaveBeenCalled();
    });

    it('provisions the isolated remote user and writes technical quota only to that user', async () => {
        const row = fixture();
        db.partnerOwnerRelayIdentity.upsert.mockResolvedValue(row);
        db.partnerOwnerRelayIdentity.update.mockImplementation(async ({ data }) => Object.assign(row, data));
        calls.searchUser.mockResolvedValue({ items: [] });
        calls.loginNewApiUser.mockResolvedValue({
            auth: { kind: 'jwt', token: 'login' },
            user: { id: auth.userId, username, role: 1 },
        });
        calls.issueCustomerAccessToken.mockImplementation(async ({ onPatCreationStarted }) => {
            await onPatCreationStarted();
            return auth.accessToken;
        });
        calls.getUser
            .mockResolvedValueOnce({ username, role: 1, status: 1, group: 'default', quota: 0 })
            .mockResolvedValueOnce({ username, role: 1, status: 1, group: partnerOwnerUserGroup(tenantId), quota: 0 })
            .mockResolvedValueOnce({
                username,
                role: 1,
                status: 1,
                group: partnerOwnerUserGroup(tenantId),
                quota: 1_000_000_000,
            });

        await expect(resolvePartnerOwnerRelayIdentity(tenantId, userId)).resolves.toEqual({ ...auth, username });
        expect(calls.createUser).toHaveBeenCalledWith({ username, password: 'owner-secret' });
        expect(db.partnerOwnerRelayIdentity.update).toHaveBeenCalledWith({
            where,
            data: { newapi_user_id: auth.userId, pat_creation_started: true },
        });
        expect(assignGroup).toHaveBeenCalledWith({ tenantId, newapiUserId: auth.userId, forOwner: true });
        expect(calls.addQuota).toHaveBeenCalledExactlyOnceWith({
            userId: auth.userId,
            quotaDelta: 1_000_000_000,
            mode: 'override',
        });
        expect(row.access_token_ciphertext).not.toContain(auth.accessToken);

        db.partnerOwnerRelayIdentity.findUnique.mockResolvedValue(row);
        await expect(resolvePartnerOwnerRelayIdentity(tenantId, userId)).resolves.toEqual({ ...auth, username });
        expect(calls.createUser).toHaveBeenCalledTimes(1);
    });

    it('fails closed if PAT creation was previously sent with an uncertain result', async () => {
        db.partnerOwnerRelayIdentity.upsert.mockResolvedValue({ ...fixture(), pat_creation_started: true });
        await expect(resolvePartnerOwnerRelayIdentity(tenantId, userId)).rejects.toMatchObject({ status: 503 });
        expect(calls.issueCustomerAccessToken).not.toHaveBeenCalled();
        expect(calls.addQuota).not.toHaveBeenCalled();
    });
});
