import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const mockResolveAdmin = vi.fn();
const mockTenantFindUnique = vi.fn();
const mockListModelPrices = vi.fn();
const mockSaveModelPrices = vi.fn();
const mockSaveModelPriceChanges = vi.fn();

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
vi.mock('@/lib/partner/model-pricing', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/partner/model-pricing')>()),
    listPartnerModelPrices: (...args: unknown[]) => mockListModelPrices(...args),
    savePartnerModelPrices: (...args: unknown[]) => mockSaveModelPrices(...args),
    savePartnerModelPriceChanges: (...args: unknown[]) => mockSaveModelPriceChanges(...args),
}));

import {
    GET as ADMIN_GET,
    POST as ADMIN_POST,
    DELETE as ADMIN_DELETE,
} from '@/app/api/admin/tenants/[id]/partner-prices/route';
import { GET as PARTNER_GET, PUT as PARTNER_PUT } from '@/app/api/partner/pricing/route';
import {
    GET as ADMIN_MODEL_GET,
    PUT as ADMIN_MODEL_PUT,
} from '@/app/api/admin/tenants/[id]/partner-model-prices/route';
import { GET as PARTNER_MODEL_GET, PUT as PARTNER_MODEL_PUT } from '@/app/api/partner/model-prices/route';

const TENANT = '11111111-2222-4333-8444-555555555555';
const PLATFORM = '00000000-0000-0000-0000-000000000001';
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const admin = (method: string) =>
    new NextRequest(`https://example.test/api/admin/tenants/${TENANT}/partner-prices`, { method });
const partner = (method: string) => new NextRequest('https://example.test/api/partner/pricing', { method });
const modelPriceRequest = (method: string, scope: 'admin' | 'partner', body?: unknown) =>
    new NextRequest(
        scope === 'admin'
            ? `https://example.test/api/admin/tenants/${TENANT}/partner-model-prices`
            : 'https://example.test/api/partner/model-prices',
        { method, ...(body !== undefined && { body: JSON.stringify(body) }) },
    );

beforeEach(() => {
    vi.resetAllMocks();
    mockTenantFindUnique.mockResolvedValue({ id: TENANT });
    mockListModelPrices.mockResolvedValue([]);
});

describe('partner model self-use prices', () => {
    const price = { group_key: 'sd', model: 'seedance', condition: '480p·video', ratio: 0.65 };

    it('passes wholesale changes and cleared self-use overrides in one save', async () => {
        mockResolveAdmin.mockResolvedValue({ role: 'superadmin', tenant_id: null });
        const ownerEdit = { ...price, ratio: null };
        const response = await ADMIN_MODEL_PUT(
            modelPriceRequest('PUT', 'admin', { prices: [price], owner_prices: [ownerEdit] }),
            context(TENANT),
        );

        expect(response.status).toBe(200);
        expect(mockSaveModelPriceChanges).toHaveBeenCalledExactlyOnceWith(TENANT, {
            wholesale: [price],
            owner: [ownerEdit],
        });
    });

    it('accepts owner-only edits and preserves wholesale-only requests', async () => {
        mockResolveAdmin.mockResolvedValue({ role: 'superadmin', tenant_id: null });

        expect(
            (await ADMIN_MODEL_PUT(modelPriceRequest('PUT', 'admin', { owner_prices: [price] }), context(TENANT)))
                .status,
        ).toBe(200);
        expect(mockSaveModelPriceChanges).toHaveBeenLastCalledWith(TENANT, { wholesale: undefined, owner: [price] });
        expect(
            (await ADMIN_MODEL_PUT(modelPriceRequest('PUT', 'admin', { prices: [price] }), context(TENANT))).status,
        ).toBe(200);
        expect(mockSaveModelPriceChanges).toHaveBeenLastCalledWith(TENANT, { wholesale: [price], owner: undefined });
    });

    it('rejects missing or invalid edits and caps combined edits', async () => {
        mockResolveAdmin.mockResolvedValue({ role: 'superadmin', tenant_id: null });
        const tooMany = { prices: Array(100).fill(price), owner_prices: [price] };
        for (const body of [{}, { owner_prices: [{ ...price, ratio: 0 }] }, tooMany]) {
            const response = await ADMIN_MODEL_PUT(modelPriceRequest('PUT', 'admin', body), context(TENANT));
            expect(response.status).toBe(400);
        }
        expect(mockSaveModelPriceChanges).not.toHaveBeenCalled();
    });

    it('requires superadmin access to edit self-use rates and exposes them on the partner read path', async () => {
        const rows = [{ cells: [{ owner_ratio: 0.65, effective_owner_ratio: 0.65 }] }];
        mockListModelPrices.mockResolvedValue(rows);
        mockResolveAdmin.mockImplementation(async (_request, role: string) =>
            role === 'staff' ? { role: 'staff', tenant_id: TENANT } : null,
        );
        expect((await ADMIN_MODEL_GET(modelPriceRequest('GET', 'admin'), context(TENANT))).status).toBe(401);
        expect(
            (await ADMIN_MODEL_PUT(modelPriceRequest('PUT', 'admin', { owner_prices: [price] }), context(TENANT)))
                .status,
        ).toBe(401);
        expect(mockSaveModelPriceChanges).not.toHaveBeenCalled();

        const response = await PARTNER_MODEL_GET(modelPriceRequest('GET', 'partner'));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ prices: rows });
        expect((await PARTNER_MODEL_PUT(modelPriceRequest('PUT', 'partner', { owner_prices: [price] }))).status).toBe(
            400,
        );
        expect(mockSaveModelPrices).not.toHaveBeenCalled();
    });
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
