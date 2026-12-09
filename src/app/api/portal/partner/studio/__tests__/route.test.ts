import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, PATCH } from '../route';

const mocks = vi.hoisted(() => ({
    getCurrentUser: vi.fn(),
    updateMany: vi.fn(),
    findTenant: vi.fn(),
    policy: vi.fn(),
    states: vi.fn(),
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        tenant: { updateMany: mocks.updateMany, findFirst: mocks.findTenant },
        toonflowResourcePolicy: { findUnique: mocks.policy },
        toonflowWorkspace: { groupBy: mocks.states },
    },
}));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser: mocks.getCurrentUser }));

const owner = { id: 'owner', tenant_id: 'tenant', role: 'staff', status: 'active' };

function request(origin = 'https://partner.test') {
    return new NextRequest('https://partner.test/api/portal/partner/studio', {
        method: 'PATCH',
        headers: { host: 'partner.test', origin, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
    });
}

beforeEach(() => {
    vi.resetAllMocks();
    mocks.getCurrentUser.mockResolvedValue(owner);
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.findTenant.mockResolvedValue({ id: 'tenant', toonflow_customer_enabled: true });
    mocks.policy.mockResolvedValue({ enabled: true, storage_quota_bytes: 4294967296n });
    mocks.states.mockResolvedValue([
        { state: 'ready', _count: { _all: 1 }, _sum: { storage_quota_bytes: 4294967296n, storage_used_bytes: 100n } },
    ]);
});

describe('partner Studio customer access settings', () => {
    it('returns only the current tenant aggregate status and quotas to an active owner', async () => {
        const response = await GET(new NextRequest('https://partner.test/api/portal/partner/studio'));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            enabled: true,
            policy: { enabled: true, storage_quota_bytes: '4294967296' },
            states: [{ state: 'ready', count: 1, storage_quota_bytes: '4294967296', storage_used_bytes: '100' }],
        });
        expect(mocks.states).toHaveBeenCalledWith(expect.objectContaining({ where: { tenant_id: 'tenant' } }));
        expect(mocks.findTenant).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: 'tenant', partner_owner_id: 'owner', status: 'active', toonflow_enabled: true },
            }),
        );
    });

    it('rejects another owner and customers when reading status', async () => {
        mocks.findTenant.mockResolvedValueOnce(null);
        expect((await GET(new NextRequest('https://partner.test/api/portal/partner/studio'))).status).toBe(403);
        mocks.getCurrentUser.mockResolvedValueOnce({ ...owner, role: 'customer' });
        expect((await GET(new NextRequest('https://partner.test/api/portal/partner/studio'))).status).toBe(403);
        expect(mocks.states).not.toHaveBeenCalled();
    });
    it('allows only same-origin requests', async () => {
        expect((await PATCH(request('https://other.test'))).status).toBe(403);
        expect(mocks.updateMany).not.toHaveBeenCalled();
    });

    it('requires an active partner owner', async () => {
        mocks.getCurrentUser.mockResolvedValueOnce({ ...owner, role: 'customer' });
        expect((await PATCH(request())).status).toBe(403);
        expect(mocks.updateMany).not.toHaveBeenCalled();
        mocks.updateMany.mockResolvedValueOnce({ count: 0 });
        expect((await PATCH(request())).status).toBe(403);
        expect(mocks.updateMany).toHaveBeenCalledWith({
            where: { id: 'tenant', status: 'active', partner_owner_id: 'owner', toonflow_enabled: true },
            data: { toonflow_customer_enabled: false },
        });
    });

    it('toggles customer access for an entitled tenant', async () => {
        const response = await PATCH(request());
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ enabled: false });
    });
});
