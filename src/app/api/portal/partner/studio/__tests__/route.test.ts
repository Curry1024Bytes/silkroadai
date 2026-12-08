import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PATCH } from '../route';

const mocks = vi.hoisted(() => ({ getCurrentUser: vi.fn(), updateMany: vi.fn() }));
vi.mock('@/lib/db', () => ({ prisma: { tenant: { updateMany: mocks.updateMany } } }));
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
});

describe('partner Studio customer access settings', () => {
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
