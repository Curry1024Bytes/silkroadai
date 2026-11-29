import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getCurrentUser, activatePartnerOffline } = vi.hoisted(() => ({
    getCurrentUser: vi.fn(),
    activatePartnerOffline: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ getCurrentUser }));
vi.mock('@/lib/order/partner-funding', () => ({ activatePartnerOffline }));

import { POST } from '@/app/api/admin/customers/[id]/set-partner/route';

const id = '9e06cc13-7777-4eda-bf9d-fb0346e18bbb';
const url = `https://portal.example/api/admin/customers/${id}/set-partner`;
const params = { params: Promise.resolve({ id }) };

beforeEach(() => {
    vi.resetAllMocks();
});

describe('POST /api/admin/customers/[id]/set-partner', () => {
    it.each(['customer', 'staff', 'admin'])('rejects a session with the %s role', async (role) => {
        getCurrentUser.mockResolvedValue({ role });
        expect((await POST(new NextRequest(url, { method: 'POST' }), params)).status).toBe(401);
        expect(activatePartnerOffline).not.toHaveBeenCalled();
    });

    it('rejects requests from another browser origin', async () => {
        getCurrentUser.mockResolvedValue({ role: 'superadmin', id: 'operator' });
        const request = new NextRequest(url, { method: 'POST', headers: { origin: 'https://other.example' } });
        expect((await POST(request, params)).status).toBe(401);
        expect(activatePartnerOffline).not.toHaveBeenCalled();
    });

    it('activates the specified account as superadmin without payment fields', async () => {
        getCurrentUser.mockResolvedValue({ role: 'superadmin', id: 'operator' });
        activatePartnerOffline.mockResolvedValue({ tenantId: 'tenant', alreadyActivated: false });
        const request = new NextRequest(url, { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } });
        const response = await POST(request, params);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ tenantId: 'tenant', alreadyActivated: false });
        expect(activatePartnerOffline).toHaveBeenCalledWith(id, 'admin:operator');
    });
});
