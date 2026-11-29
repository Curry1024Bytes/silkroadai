import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const mockResolveAdmin = vi.fn();
const mockTenantFindUnique = vi.fn();

vi.mock('@/lib/admin/auth', () => ({ resolveAdmin: (...a: unknown[]) => mockResolveAdmin(...a) }));
vi.mock('@/lib/admin-auth', () => ({
    unauthorizedResponse: () => NextResponse.json({ error: '未授权' }, { status: 401 }),
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        tenant: { findUnique: (...a: unknown[]) => mockTenantFindUnique(...a) },
        partnerGroupPrice: { findMany: async () => [] },
        channelGroup: { findMany: async () => [] },
    },
}));

import {
    GET as ADMIN_GET,
    POST as ADMIN_POST,
    DELETE as ADMIN_DELETE,
} from '@/app/api/admin/tenants/[id]/partner-prices/route';
import { GET as PARTNER_GET, PUT as PARTNER_PUT } from '@/app/api/partner/pricing/route';

const TENANT = '11111111-2222-3333-4444-555555555555';
const PLATFORM = '00000000-0000-0000-0000-000000000001';
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const admin = (method: string) =>
    new NextRequest(`https://example.test/api/admin/tenants/${TENANT}/partner-prices`, { method });
const partner = (method: string) => new NextRequest('https://example.test/api/partner/pricing', { method });

beforeEach(() => {
    vi.resetAllMocks();
    mockTenantFindUnique.mockResolvedValue({ id: TENANT });
});

describe('historical partner tier prices', () => {
    it('supports operator reads and directs mutations to the model pricing API', async () => {
        mockResolveAdmin.mockResolvedValue({ role: 'superadmin', tenant_id: null });
        expect((await ADMIN_GET(admin('GET'), context(TENANT))).status).toBe(200);
        expect((await ADMIN_POST(admin('POST'), context(TENANT))).status).toBe(410);
        expect((await ADMIN_DELETE(admin('DELETE'), context(TENANT))).status).toBe(410);
        expect((await ADMIN_POST(admin('POST'), context(PLATFORM))).status).toBe(400);
    });

    it('supports tenant reads and rejects historical retail mutations', async () => {
        mockResolveAdmin.mockResolvedValue({ role: 'staff', tenant_id: TENANT });
        expect((await PARTNER_GET(partner('GET'))).status).toBe(200);
        const response = await PARTNER_PUT(partner('PUT'));
        expect(response.status).toBe(410);
        expect(await response.json()).toMatchObject({ error: 'model_pricing_required' });
    });

    it('requires authentication for historical reads and mutations', async () => {
        expect((await ADMIN_POST(admin('POST'), context(TENANT))).status).toBe(401);
        expect((await PARTNER_PUT(partner('PUT'))).status).toBe(401);
    });
});
