import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const mockResolveAdmin = vi.fn();
const mockTenantFindUnique = vi.fn();
const mockListModelPrices = vi.fn();
const mockListGroupDefaults = vi.fn();
const mockListPurchaseMarkups = vi.fn();
const mockListRetailMarkups = vi.fn();
const mockSaveModelPriceChanges = vi.fn();
const mockAdminComparison = vi.fn();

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
    listPartnerModelGroupDefaults: (...args: unknown[]) => mockListGroupDefaults(...args),
    listPartnerPurchaseMarkups: (...args: unknown[]) => mockListPurchaseMarkups(...args),
    listPartnerRetailMarkups: (...args: unknown[]) => mockListRetailMarkups(...args),
    savePartnerModelPriceChanges: (...args: unknown[]) => mockSaveModelPriceChanges(...args),
}));
vi.mock('@/lib/partner/admin-price-comparison', () => ({
    loadPartnerAdminPriceComparison: (...args: unknown[]) => mockAdminComparison(...args),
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
    mockListGroupDefaults.mockResolvedValue([]);
    mockListPurchaseMarkups.mockResolvedValue([]);
    mockListRetailMarkups.mockResolvedValue([]);
    mockAdminComparison.mockResolvedValue({ group_comparisons: [], model_comparisons: [] });
});

describe('partner model self-use prices', () => {
    const price = { group_key: 'sd', model: 'seedance', condition: '480p·video', ratio: 0.65 };

    it('requires a tier template for wholesale changes and saves self-use edits separately', async () => {
        mockResolveAdmin.mockResolvedValue({ role: 'superadmin', tenant_id: null });
        const ownerEdit = { ...price, ratio: null };
        const wholesaleResponse = await ADMIN_MODEL_PUT(
            modelPriceRequest('PUT', 'admin', { prices: [price], owner_prices: [ownerEdit] }),
            context(TENANT),
        );

        expect(wholesaleResponse.status).toBe(400);
        expect(await wholesaleResponse.json()).toMatchObject({ error: 'wholesale_template_required' });
        expect(mockSaveModelPriceChanges).not.toHaveBeenCalled();

        const ownerResponse = await ADMIN_MODEL_PUT(
            modelPriceRequest('PUT', 'admin', { owner_prices: [ownerEdit] }),
            context(TENANT),
        );
        expect(ownerResponse.status).toBe(200);
        expect(mockSaveModelPriceChanges).toHaveBeenCalledExactlyOnceWith(
            TENANT,
            { owner: [ownerEdit] },
            { owner: undefined },
        );
    });

    it('accepts owner-only edits and directs wholesale-only requests to tier templates', async () => {
        mockResolveAdmin.mockResolvedValue({ role: 'superadmin', tenant_id: null });

        expect(
            (await ADMIN_MODEL_PUT(modelPriceRequest('PUT', 'admin', { owner_prices: [price] }), context(TENANT)))
                .status,
        ).toBe(200);
        expect(mockSaveModelPriceChanges).toHaveBeenLastCalledWith(TENANT, { owner: [price] }, { owner: undefined });
        const wholesaleResponse = await ADMIN_MODEL_PUT(
            modelPriceRequest('PUT', 'admin', { prices: [price] }),
            context(TENANT),
        );
        expect(wholesaleResponse.status).toBe(400);
        expect(await wholesaleResponse.json()).toMatchObject({ error: 'wholesale_template_required' });
        expect(mockSaveModelPriceChanges).toHaveBeenCalledTimes(1);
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
        expect(await response.json()).toEqual({ prices: rows, group_defaults: [], group_retail_markups: [] });
        expect((await PARTNER_MODEL_PUT(modelPriceRequest('PUT', 'partner', { owner_prices: [price] }))).status).toBe(
            400,
        );
        expect(mockSaveModelPriceChanges).not.toHaveBeenCalled();
    });

    it('reads group defaults for admins, rejects template-owned writes, and keeps partner retail edits', async () => {
        const group = { group_key: 'text', ratio: 0.12 };
        const defaults = [
            {
                group_key: group.group_key,
                billing_group: 'chat-group',
                group_name: 'Text',
                wholesale_ratio: 0.12,
                retail_ratio: null,
                owner_ratio: null,
            },
        ];
        const comparison = {
            group_comparisons: [{ group_key: 'text', purchase_ratio: 0.1, platform_ratio: 0.15 }],
            model_comparisons: [],
        };
        mockListGroupDefaults.mockResolvedValue(defaults);
        mockAdminComparison.mockResolvedValue(comparison);
        mockResolveAdmin.mockImplementation(async (_request, role: string) => ({ role, tenant_id: TENANT }));

        const adminRead = await ADMIN_MODEL_GET(modelPriceRequest('GET', 'admin'), context(TENANT));
        expect(adminRead.status).toBe(200);
        expect(await adminRead.json()).toEqual({
            prices: [],
            group_defaults: defaults,
            group_purchase_markups: [],
            ...comparison,
        });

        const adminWrite = await ADMIN_MODEL_PUT(
            modelPriceRequest('PUT', 'admin', { group_prices: [group], prices: [price] }),
            context(TENANT),
        );
        expect(adminWrite.status).toBe(400);
        expect(await adminWrite.json()).toMatchObject({ error: 'wholesale_template_required' });
        expect(mockSaveModelPriceChanges).not.toHaveBeenCalled();

        const retail = { ...group, ratio: 0.15 };
        const partnerResponse = await PARTNER_MODEL_PUT(
            modelPriceRequest('PUT', 'partner', { group_prices: [retail] }),
        );
        expect(partnerResponse.status).toBe(200);
        expect(mockSaveModelPriceChanges).toHaveBeenLastCalledWith(
            TENANT,
            { retail: undefined },
            { retail: [retail] },
            undefined,
            undefined,
        );
        expect(await partnerResponse.json()).toEqual({
            prices: [],
            group_defaults: defaults,
            group_retail_markups: [],
        });
        expect(mockAdminComparison).toHaveBeenCalledTimes(1);
        expect(
            (await PARTNER_MODEL_PUT(modelPriceRequest('PUT', 'partner', { owner_group_prices: [group] }))).status,
        ).toBe(400);
    });

    it('shows a group to the partner when a text model already has wholesale pricing', async () => {
        const group = {
            group_key: 'text',
            billing_group: 'chat-group',
            group_name: 'Text',
            wholesale_ratio: null,
            retail_ratio: null,
            owner_ratio: null,
        };
        mockListGroupDefaults.mockResolvedValue([group, { ...group, group_key: 'unoffered' }]);
        mockListModelPrices.mockResolvedValue([
            { group_key: 'text', supports_group_default: true, cells: [{ effective_wholesale_ratio: 0.12 }] },
        ]);
        mockResolveAdmin.mockResolvedValue({ role: 'staff', tenant_id: TENANT });

        const response = await PARTNER_MODEL_GET(modelPriceRequest('GET', 'partner'));
        expect(await response.json()).toMatchObject({ group_defaults: [group] });
    });

    it('retains group defaults when only a video specification has wholesale pricing', async () => {
        const group = {
            group_key: 'sd',
            billing_group: 'SD',
            group_name: 'SD',
            wholesale_ratio: null,
            retail_ratio: null,
            owner_ratio: null,
        };
        mockListGroupDefaults.mockResolvedValue([group]);
        mockListModelPrices.mockResolvedValue([
            {
                group_key: 'sd',
                supports_group_default: true,
                cells: [
                    { condition: '', effective_wholesale_ratio: null },
                    { condition: '480p', effective_wholesale_ratio: 0.4 },
                ],
            },
        ]);
        mockResolveAdmin.mockResolvedValue({ role: 'staff', tenant_id: TENANT });
        const response = await PARTNER_MODEL_GET(modelPriceRequest('GET', 'partner'));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ group_defaults: [group] });
    });
});

describe('partner group purchase markup API', () => {
    const markup = { group_key: 'text', markup_percent: 20 };

    it('returns purchase rules to admins and directs updates to tier templates', async () => {
        mockResolveAdmin.mockResolvedValue({ role: 'superadmin', tenant_id: null });
        mockListPurchaseMarkups.mockResolvedValue([markup]);
        const read = await ADMIN_MODEL_GET(modelPriceRequest('GET', 'admin'), context(TENANT));
        expect(read.status).toBe(200);
        expect(await read.json()).toMatchObject({ group_purchase_markups: [markup] });
        expect(mockListPurchaseMarkups).toHaveBeenCalledWith(TENANT);

        for (const value of [0, 20.3456, 1000, null]) {
            const edit = { ...markup, markup_percent: value };
            const response = await ADMIN_MODEL_PUT(
                modelPriceRequest('PUT', 'admin', { group_purchase_markups: [edit] }),
                context(TENANT),
            );
            expect(response.status).toBe(400);
            expect(await response.json()).toMatchObject({ error: 'wholesale_template_required' });
        }
        expect(mockSaveModelPriceChanges).not.toHaveBeenCalled();
    });

    it('accepts each scalar retail unit and rejects mixed or non-positive amounts at the API boundary', async () => {
        mockResolveAdmin.mockResolvedValue({ role: 'staff', tenant_id: TENANT });
        const identity = { group_key: 'media', model: 'media-model', condition: '' };
        for (const field of [
            'price_cny_per_second',
            'price_cny_per_image',
            'price_cny_per_call',
            'price_cny_per_million_tokens',
        ]) {
            const edit = { ...identity, [field]: 0.23 };
            const response = await PARTNER_MODEL_PUT(modelPriceRequest('PUT', 'partner', { prices: [edit] }));
            expect(response.status).toBe(200);
            expect(mockSaveModelPriceChanges.mock.lastCall?.[1]).toEqual({ retail: [edit] });
        }
        mockSaveModelPriceChanges.mockClear();
        for (const edit of [
            { ...identity, price_cny_per_call: 0 },
            { ...identity, price_cny_per_million_tokens: -1 },
            { ...identity, price_cny_per_image: 0.23, ratio: 0.4 },
            { ...identity, price_cny_per_second: 0.000000001 },
        ]) {
            expect((await PARTNER_MODEL_PUT(modelPriceRequest('PUT', 'partner', { prices: [edit] }))).status).toBe(400);
        }
        expect(mockSaveModelPriceChanges).not.toHaveBeenCalled();
    });

    it('validates the percent range and the aggregate edit limit', async () => {
        mockResolveAdmin.mockResolvedValue({ role: 'superadmin', tenant_id: null });
        for (const value of [-1, 0.00001, 1000.0001, '20']) {
            const response = await ADMIN_MODEL_PUT(
                modelPriceRequest('PUT', 'admin', {
                    group_purchase_markups: [{ ...markup, markup_percent: value }],
                }),
                context(TENANT),
            );
            expect(response.status).toBe(400);
        }
        const tooMany = await ADMIN_MODEL_PUT(
            modelPriceRequest('PUT', 'admin', {
                group_purchase_markups: Array(100).fill(markup),
                group_prices: [{ group_key: 'text', ratio: 0.12 }],
            }),
            context(TENANT),
        );
        expect(tooMany.status).toBe(400);
        expect(mockSaveModelPriceChanges).not.toHaveBeenCalled();
    });

    it('keeps purchase rules scoped to superadmin requests', async () => {
        mockResolveAdmin.mockImplementation(async (_request, role: string) =>
            role === 'staff' ? { role: 'staff', tenant_id: TENANT } : null,
        );
        const edits = { group_purchase_markups: [markup] };
        expect((await ADMIN_MODEL_PUT(modelPriceRequest('PUT', 'admin', edits), context(TENANT))).status).toBe(401);
        expect((await PARTNER_MODEL_PUT(modelPriceRequest('PUT', 'partner', edits))).status).toBe(400);
        const read = await PARTNER_MODEL_GET(modelPriceRequest('GET', 'partner'));
        expect(await read.json()).not.toHaveProperty('group_purchase_markups');
        expect(mockListPurchaseMarkups).not.toHaveBeenCalled();
        expect(mockSaveModelPriceChanges).not.toHaveBeenCalled();
    });
});

describe('partner group retail markup API', () => {
    const markup = { group_key: 'text', markup_percent: 20 };

    it('reads the tenant rule and saves markup with model overrides and clear operations', async () => {
        mockResolveAdmin.mockResolvedValue({ role: 'staff', tenant_id: TENANT });
        const retailMarkup = { ...markup, billing_group: 'chat-group', group_name: 'Text' };
        mockListRetailMarkups.mockResolvedValue([retailMarkup]);
        const read = await PARTNER_MODEL_GET(modelPriceRequest('GET', 'partner'));
        expect(read.status).toBe(200);
        expect(await read.json()).toMatchObject({ group_retail_markups: [retailMarkup] });
        expect(mockListRetailMarkups).toHaveBeenCalledWith(TENANT);
        expect(mockListPurchaseMarkups).not.toHaveBeenCalled();

        const manualPrice = { group_key: markup.group_key, model: 'text-model', condition: '', ratio: 0.12 };
        for (const value of [0, 20.3456, 1000, null]) {
            const edit = { ...markup, markup_percent: value };
            const response = await PARTNER_MODEL_PUT(
                modelPriceRequest('PUT', 'partner', { group_retail_markups: [edit], prices: [manualPrice] }),
            );
            expect(response.status).toBe(200);
            const [tenant, changes, groupChanges, purchaseEdits, retailEdits] =
                mockSaveModelPriceChanges.mock.lastCall!;
            expect(tenant).toBe(TENANT);
            expect(changes).toEqual({ retail: [manualPrice] });
            expect(groupChanges).toEqual({ retail: undefined });
            expect(purchaseEdits ?? []).toEqual([]);
            expect(retailEdits).toEqual([edit]);
        }
    });

    it('validates the percent range and the aggregate edit limit', async () => {
        mockResolveAdmin.mockResolvedValue({ role: 'staff', tenant_id: TENANT });
        for (const value of [-1, 0.00001, 1000.0001, '20']) {
            const response = await PARTNER_MODEL_PUT(
                modelPriceRequest('PUT', 'partner', {
                    group_retail_markups: [{ ...markup, markup_percent: value }],
                }),
            );
            expect(response.status).toBe(400);
        }
        const tooMany = await PARTNER_MODEL_PUT(
            modelPriceRequest('PUT', 'partner', {
                group_retail_markups: Array(100).fill(markup),
                prices: [{ group_key: 'text', model: 'text-model', condition: '', ratio: 0.12 }],
            }),
        );
        expect(tooMany.status).toBe(400);
        expect(mockSaveModelPriceChanges).not.toHaveBeenCalled();
    });

    it('requires a scoped partner route for retail markup edits', async () => {
        const body = { group_retail_markups: [markup] };
        const request = modelPriceRequest('PUT', 'partner', body);
        expect((await PARTNER_MODEL_PUT(request)).status).toBe(401);

        mockResolveAdmin.mockResolvedValue({ role: 'staff', tenant_id: PLATFORM });
        expect((await PARTNER_MODEL_PUT(modelPriceRequest('PUT', 'partner', body))).status).toBe(403);

        mockResolveAdmin.mockResolvedValue({ role: 'staff', tenant_id: TENANT });
        const spoofed = modelPriceRequest('PUT', 'partner', { ...body, tenant_id: PLATFORM });
        expect((await PARTNER_MODEL_PUT(spoofed)).status).toBe(400);

        mockResolveAdmin.mockResolvedValue({ role: 'superadmin', tenant_id: null });
        const admin = modelPriceRequest('PUT', 'admin', body);
        expect((await ADMIN_MODEL_PUT(admin, context(TENANT))).status).toBe(400);
        expect(mockSaveModelPriceChanges).not.toHaveBeenCalled();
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
