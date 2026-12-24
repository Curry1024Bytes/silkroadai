import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockCatalogGuard = vi.fn();
vi.mock('@/lib/admin/pricing-publish-lock', async () => ({
    ...(await vi.importActual<typeof import('@/lib/admin/pricing-publish-lock')>('@/lib/admin/pricing-publish-lock')),
    assertPricingCatalogWritable: (...args: unknown[]) => mockCatalogGuard(...args),
}));
import { PricingPublishError } from '@/lib/admin/pricing-publish-lock';
import { NextRequest, NextResponse } from 'next/server';

const mockResolveAdmin = vi.fn();
const mockFindMany = vi.fn();
const mockCount = vi.fn();
const mockGroupFindMany = vi.fn();
const mockFindFirst = vi.fn();
const mockCreate = vi.fn();
const mockUpdate = vi.fn();
const mockDelete = vi.fn();
const mockFindCostRule = vi.fn();
const mockFindPrice = vi.fn();
const mockListChannels = vi.fn();

vi.mock('@/lib/admin/auth', () => ({ resolveAdmin: (...a: unknown[]) => mockResolveAdmin(...a) }));
vi.mock('@/lib/admin-auth', () => ({
    unauthorizedResponse: () => NextResponse.json({ error: '未授权' }, { status: 401 }),
}));
vi.mock('@/lib/newapi/client', () => ({
    listChannels: (...args: unknown[]) => mockListChannels(...args),
}));
// Real tenant-scope so the where-wiring is exercised end-to-end.
vi.mock('@/lib/db', () => ({
    prisma: {
        catalogModel: {
            findMany: (...a: unknown[]) => mockFindMany(...a),
            count: (...a: unknown[]) => mockCount(...a),
            findFirst: (...a: unknown[]) => mockFindFirst(...a),
            create: (...a: unknown[]) => mockCreate(...a),
            update: (...a: unknown[]) => mockUpdate(...a),
            delete: (...a: unknown[]) => mockDelete(...a),
        },
        pricingCostRule: { findFirst: (...a: unknown[]) => mockFindCostRule(...a) },
        catalogPrice: { findFirst: (...a: unknown[]) => mockFindPrice(...a) },
        channelGroup: { findMany: (...a: unknown[]) => mockGroupFindMany(...a) },
        $transaction: async (fn: (tx: unknown) => unknown) =>
            fn({
                catalogModel: {
                    findMany: (...a: unknown[]) => mockFindMany(...a),
                    count: (...a: unknown[]) => mockCount(...a),
                    findFirst: (...a: unknown[]) => mockFindFirst(...a),
                    create: (...a: unknown[]) => mockCreate(...a),
                    update: (...a: unknown[]) => mockUpdate(...a),
                    delete: (...a: unknown[]) => mockDelete(...a),
                },
                pricingCostRule: { findFirst: (...a: unknown[]) => mockFindCostRule(...a) },
                catalogPrice: { findFirst: (...a: unknown[]) => mockFindPrice(...a) },
                channelGroup: { findMany: (...a: unknown[]) => mockGroupFindMany(...a) },
            }),
    },
}));

import { GET, POST } from '@/app/api/admin/models/route';
import { GET as GET_ID, PUT, DELETE } from '@/app/api/admin/models/[id]/route';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';

const SUPERADMIN = { role: 'superadmin', tenant_id: null, user: null, viaBreakGlass: true };
const PARTNER = { role: 'admin', tenant_id: 'tenant-7', user: { id: 'admin-1' }, viaBreakGlass: false };

function req(method = 'GET', body?: object, url = 'https://x/api/admin/models') {
    return new NextRequest(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
    });
}
const params = (id = 'm1') => Promise.resolve({ id });

const VALID_CREATE = {
    slug: 'gpt-5.4',
    display_name: 'GPT-5.4',
    vendor: 'openai',
    upstream_map: { pool: { channel_id: 3, upstream_model: 'gpt-5.4' } },
};

beforeEach(() => {
    vi.clearAllMocks();
    mockResolveAdmin.mockResolvedValue(SUPERADMIN);
    mockFindMany.mockResolvedValue([]);
    mockCount.mockResolvedValue(0);
    mockGroupFindMany.mockResolvedValue([
        {
            tenant_id: PLATFORM_TENANT_ID,
            key: 'pool',
            newapi_group: 'default',
            newapi_channel_ids: [3],
            is_default: true,
            enabled: true,
            tier_level: 0,
        },
    ]);
    mockFindFirst.mockResolvedValue(null);
    mockCreate.mockImplementation(({ data }: { data: object }) => Promise.resolve({ id: 'm1', ...data }));
    mockUpdate.mockImplementation(({ data }: { data: object }) => Promise.resolve({ id: 'm1', ...data }));
    mockFindCostRule.mockResolvedValue(null);
    mockFindPrice.mockResolvedValue(null);
    mockListChannels.mockResolvedValue([]);
});

describe('GET /api/admin/models', () => {
    it('401 when not an admin', async () => {
        mockResolveAdmin.mockResolvedValue(null);
        expect((await GET(req())).status).toBe(401);
        expect(mockFindMany).not.toHaveBeenCalled();
        expect(mockListChannels).not.toHaveBeenCalled();
    });

    it('superadmin → no tenant filter; partner admin → tenant-scoped', async () => {
        await GET(req());
        expect(mockFindMany.mock.calls[0][0].where).not.toHaveProperty('tenant_id');

        mockResolveAdmin.mockResolvedValue(PARTNER);
        await GET(req());
        expect(mockFindMany.mock.calls[2][0].where.tenant_id).toBe('tenant-7');
    });

    it('applies pagination and model query conditions', async () => {
        mockCount.mockResolvedValue(23);

        const res = await GET(
            req(
                'GET',
                undefined,
                'https://x/api/admin/models?page=2&page_size=10&q=GPT&vendor=OpenAI&modality=chat&enabled=false',
            ),
        );

        expect(res.status).toBe(200);
        expect(mockFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    OR: [
                        { display_name: { contains: 'GPT', mode: 'insensitive' } },
                        { slug: { contains: 'GPT', mode: 'insensitive' } },
                    ],
                    vendor: { contains: 'OpenAI', mode: 'insensitive' },
                    modality: 'chat',
                    enabled: false,
                }),
                skip: 10,
                take: 10,
            }),
        );
        expect(mockCount).toHaveBeenCalledWith({
            where: expect.objectContaining({
                vendor: { contains: 'OpenAI', mode: 'insensitive' },
                modality: 'chat',
                enabled: false,
            }),
        });
        await expect(res.json()).resolves.toMatchObject({ total: 23, page: 2, page_size: 10, total_pages: 3 });
    });

    it('hides archived models by default and supports archived-only or all-model views', async () => {
        await GET(req());
        expect(mockFindMany.mock.calls[0][0].where.archived).toBe(false);

        await GET(req('GET', undefined, 'https://x/api/admin/models?archived=true'));
        expect(mockFindMany.mock.calls[2][0].where.archived).toBe(true);

        await GET(req('GET', undefined, 'https://x/api/admin/models?archived=all'));
        expect(mockFindMany.mock.calls[4][0].where).not.toHaveProperty('archived');
    });

    it('filters by model plaza category while returning category counts from the other filters', async () => {
        mockFindMany
            .mockResolvedValueOnce([
                { id: 'text-1', slug: 'gpt-5.4' },
                { id: 'image-1', slug: 'gpt-image-2' },
                { id: 'audio-1', slug: 'whisper-1' },
            ])
            .mockResolvedValueOnce([{ id: 'text-1', slug: 'gpt-5.4' }]);
        mockCount.mockResolvedValue(1);

        const response = await GET(req('GET', undefined, 'https://x/api/admin/models?model_type=text'));

        expect(response.status).toBe(200);
        expect(mockFindMany.mock.calls[1][0].where.id.in).toEqual(['text-1']);
        await expect(response.json()).resolves.toMatchObject({
            total: 1,
            model_type_total: 3,
            model_type_counts: { text: 1, image: 1, audio: 1 },
        });
    });

    it('returns tier and channel labels for upstream mappings', async () => {
        mockGroupFindMany.mockResolvedValue([
            {
                tenant_id: PLATFORM_TENANT_ID,
                key: 'sale-tier',
                display_name: 'GPT 特惠',
            },
            {
                tenant_id: 'tenant-7',
                key: 'sale-tier',
                display_name: '企业特惠',
            },
        ]);
        mockListChannels.mockResolvedValue([{ id: 3, name: 'GPT 特惠主渠道' }]);

        const res = await GET(req());

        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toMatchObject({
            labels: {
                tiers: {
                    [PLATFORM_TENANT_ID]: { 'sale-tier': { display_name: 'GPT 特惠' } },
                    'tenant-7': { 'sale-tier': { display_name: '企业特惠' } },
                },
                channels: { '3': { name: 'GPT 特惠主渠道' } },
            },
        });
        expect(mockListChannels).toHaveBeenCalledTimes(1);
    });

    it('keeps model listing available when channel labels cannot be loaded', async () => {
        mockListChannels.mockRejectedValue(new Error('new-api unavailable'));

        const res = await GET(req());

        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toMatchObject({ labels: { tiers: expect.any(Object), channels: {} } });
    });
});

describe('POST /api/admin/models', () => {
    it('401 when not an admin', async () => {
        mockResolveAdmin.mockResolvedValue(null);
        expect((await POST(req('POST', VALID_CREATE))).status).toBe(401);
    });

    it('400 on invalid body (missing required fields)', async () => {
        expect((await POST(req('POST', { slug: 'x' }))).status).toBe(400);
    });

    it('409 on duplicate slug within tenant', async () => {
        mockFindFirst.mockResolvedValue({ id: 'existing', slug: 'gpt-5.4' });
        const res = await POST(req('POST', VALID_CREATE));
        expect(res.status).toBe(409);
        expect(mockCreate).not.toHaveBeenCalled();
    });

    it('stamps tenant_id = platform tenant for superadmin', async () => {
        const res = await POST(req('POST', VALID_CREATE));
        expect(res.status).toBe(201);
        expect(mockCreate.mock.calls[0][0].data.tenant_id).toBe(PLATFORM_TENANT_ID);
        expect(mockCreate.mock.calls[0][0].data.slug).toBe('gpt-5.4');
        expect(mockCreate.mock.calls[0][0].data.archived).toBe(false);
    });

    it('stores upstream description separately from a local override', async () => {
        const res = await POST(
            req('POST', {
                ...VALID_CREATE,
                upstream_description: ' Upstream description ',
                description_override: ' Local description ',
            }),
        );

        expect(res.status).toBe(201);
        expect(mockCreate.mock.calls[0][0].data).toMatchObject({
            upstream_description: 'Upstream description',
            description_override: 'Local description',
        });
    });

    it('stamps the partner admin tenant_id', async () => {
        mockResolveAdmin.mockResolvedValue(PARTNER);
        await POST(req('POST', VALID_CREATE));
        expect(mockCreate.mock.calls[0][0].data.tenant_id).toBe('tenant-7');
    });

    it('rejects an enabled model whose tier/channel mapping is not in the active topology', async () => {
        const res = await POST(
            req('POST', {
                ...VALID_CREATE,
                upstream_map: { ghost: { channel_id: 3, upstream_model: 'gpt-5.4' } },
            }),
        );
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('channel_group_topology_invalid');
        expect(mockCreate).not.toHaveBeenCalled();
    });

    it('allows a disabled draft model with an empty upstream map', async () => {
        const res = await POST(req('POST', { ...VALID_CREATE, enabled: false, upstream_map: {} }));
        expect(res.status).toBe(201);
        expect(mockCreate).toHaveBeenCalled();
    });
});

describe('GET/PUT/DELETE /api/admin/models/[id]', () => {
    it('GET 404 when not found in tenant', async () => {
        mockFindFirst.mockResolvedValue(null);
        const res = await GET_ID(req('GET', undefined, 'https://x/api/admin/models/m1'), { params: params() });
        expect(res.status).toBe(404);
        // tenant scope joined the where
        expect(mockFindFirst.mock.calls[0][0].where).toHaveProperty('id', 'm1');
    });

    it('PUT updates a tenant-owned model (404 otherwise)', async () => {
        mockFindFirst.mockResolvedValue(null);
        expect(
            (await PUT(req('PUT', { display_name: 'X' }, 'https://x/api/admin/models/m1'), { params: params() }))
                .status,
        ).toBe(404);

        mockFindFirst.mockResolvedValue({
            id: 'm1',
            tenant_id: PLATFORM_TENANT_ID,
            slug: 'gpt-5.4',
            enabled: true,
            upstream_map: { pool: { channel_id: 99, upstream_model: 'retired-upstream-model' } },
        });
        const res = await PUT(req('PUT', { display_name: 'New Name' }, 'https://x/api/admin/models/m1'), {
            params: params(),
        });
        expect(res.status).toBe(200);
        expect(mockUpdate.mock.calls[0][0].data.display_name).toBe('New Name');
    });

    it('PUT can edit or clear descriptions without changing routing', async () => {
        mockFindFirst.mockResolvedValue({
            id: 'm1',
            tenant_id: PLATFORM_TENANT_ID,
            slug: 'doubao-seedance-2-5-260628',
            enabled: true,
            upstream_map: VALID_CREATE.upstream_map,
        });

        const edit = await PUT(req('PUT', { description_override: '本地补充说明' }, 'https://x/api/admin/models/m1'), {
            params: params(),
        });

        expect(edit.status).toBe(200);
        expect(mockUpdate.mock.calls[0][0].data).toEqual({ description_override: '本地补充说明' });

        const clear = await PUT(req('PUT', { description_override: '   ' }, 'https://x/api/admin/models/m1'), {
            params: params(),
        });

        expect(clear.status).toBe(200);
        expect(mockUpdate.mock.calls[1][0].data).toEqual({ description_override: null });
    });

    it('PUT archives and restores a model without changing its enabled state', async () => {
        mockFindFirst.mockResolvedValue({
            id: 'm1',
            tenant_id: PLATFORM_TENANT_ID,
            slug: 'gpt-5.4',
            enabled: true,
            upstream_map: { pool: { channel_id: 99, upstream_model: 'retired-upstream-model' } },
        });

        const archive = await PUT(req('PUT', { archived: true }, 'https://x/api/admin/models/m1'), {
            params: params(),
        });
        expect(archive.status).toBe(200);
        expect(mockUpdate.mock.calls[0][0].data).toEqual({ archived: true });

        const restore = await PUT(req('PUT', { archived: false }, 'https://x/api/admin/models/m1'), {
            params: params(),
        });
        expect(restore.status).toBe(200);
        expect(mockUpdate.mock.calls[1][0].data).toEqual({ archived: false });
    });

    it('requires verified price publication before enabling an imported pricing draft', async () => {
        mockFindFirst.mockResolvedValue({
            id: 'm1',
            tenant_id: PLATFORM_TENANT_ID,
            enabled: false,
            pricing_draft: true,
            upstream_map: {},
            pending_upstream_map: VALID_CREATE.upstream_map,
        });
        const res = await PUT(req('PUT', { enabled: true }, 'https://x/api/admin/models/m1'), {
            params: params(),
        });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: 'pricing_draft' });
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('cannot add a pending tier to an enabled model by editing its public mapping', async () => {
        const pending = { another: { channel_id: 5, upstream_model: 'gpt-5.4' } };
        mockFindFirst.mockResolvedValue({
            id: 'm1',
            tenant_id: PLATFORM_TENANT_ID,
            enabled: true,
            upstream_map: VALID_CREATE.upstream_map,
            pending_upstream_map: pending,
        });
        const res = await PUT(
            req('PUT', { upstream_map: { ...VALID_CREATE.upstream_map, ...pending } }, 'https://x/api/admin/models/m1'),
            { params: params() },
        );
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: 'pricing_draft' });
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it.each([false, true])('PUT enabling a model restores visibility when enabled was %s', async (enabled) => {
        mockFindFirst.mockResolvedValue({
            id: 'm1',
            tenant_id: PLATFORM_TENANT_ID,
            slug: 'gpt-5.4',
            enabled,
            archived: true,
            upstream_map: VALID_CREATE.upstream_map,
        });
        const res = await PUT(req('PUT', { enabled: true }, 'https://x/api/admin/models/m1'), {
            params: params(),
        });
        expect(res.status).toBe(200);
        expect(mockUpdate.mock.calls[0][0].data).toEqual({ enabled: true, archived: false });
    });

    it('PUT preserves an explicitly requested archive state while enabling a model', async () => {
        mockFindFirst.mockResolvedValue({
            id: 'm1',
            tenant_id: PLATFORM_TENANT_ID,
            slug: 'gpt-5.4',
            enabled: false,
            archived: false,
            upstream_map: VALID_CREATE.upstream_map,
        });
        const res = await PUT(req('PUT', { enabled: true, archived: true }, 'https://x/api/admin/models/m1'), {
            params: params(),
        });
        expect(res.status).toBe(200);
        expect(mockUpdate.mock.calls[0][0].data).toEqual({ enabled: true, archived: true });
    });

    it('PUT rejects moving an enabled model onto a channel owned by another tier', async () => {
        mockFindFirst.mockResolvedValue({
            id: 'm1',
            tenant_id: PLATFORM_TENANT_ID,
            slug: 'gpt-5.4',
            enabled: true,
            upstream_map: VALID_CREATE.upstream_map,
        });
        const res = await PUT(
            req(
                'PUT',
                { upstream_map: { pool: { channel_id: 99, upstream_model: 'gpt-5.4' } } },
                'https://x/api/admin/models/m1',
            ),
            { params: params() },
        );
        expect(res.status).toBe(409);
        expect((await res.json()).issues).toContainEqual({
            code: 'channel_not_owned_by_tier',
            tier: 'pool',
            channel_id: 99,
            owner: null,
        });
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('DELETE removes a tenant-owned model (404 otherwise)', async () => {
        mockFindFirst.mockResolvedValue({ id: 'm1' });
        mockDelete.mockResolvedValue(undefined);
        const res = await DELETE(req('DELETE', undefined, 'https://x/api/admin/models/m1'), { params: params() });
        expect(res.status).toBe(200);
        expect(mockDelete).toHaveBeenCalled();
    });

    it('DELETE preserves cost history by refusing to remove a model that has cost rules', async () => {
        mockFindFirst.mockResolvedValue({ id: 'm1' });
        mockFindCostRule.mockResolvedValue({ id: 'cost-rule-1' });

        const res = await DELETE(req('DELETE', undefined, 'https://x/api/admin/models/m1'), { params: params() });

        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: 'model_has_pricing_history' });
        expect(mockFindCostRule).toHaveBeenCalledWith({ where: { model_id: 'm1' }, select: { id: true } });
        expect(mockDelete).not.toHaveBeenCalled();
    });

    it('DELETE preserves published price history by refusing to remove a priced model', async () => {
        mockFindFirst.mockResolvedValue({ id: 'm1' });
        mockFindPrice.mockResolvedValue({ id: 'price-1' });

        const res = await DELETE(req('DELETE', undefined, 'https://x/api/admin/models/m1'), { params: params() });

        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: 'model_has_pricing_history' });
        expect(mockDelete).not.toHaveBeenCalled();
    });
});

it.each(['create', 'update', 'delete'])(
    'blocks model %s before reading or writing while a price publication is active',
    async (operation) => {
        mockCatalogGuard.mockRejectedValueOnce(new PricingPublishError('pricing_publish_busy', 'busy'));
        const response =
            operation === 'create'
                ? await POST(req('POST', VALID_CREATE))
                : operation === 'update'
                  ? await PUT(req('PUT', { display_name: 'New' }), { params: params() })
                  : await DELETE(req('DELETE'), { params: params() });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: 'pricing_publish_busy' });
        expect(mockFindFirst).not.toHaveBeenCalled();
        expect(mockCreate).not.toHaveBeenCalled();
        expect(mockUpdate).not.toHaveBeenCalled();
        expect(mockDelete).not.toHaveBeenCalled();
    },
);

it.each(['P2028', 'P2034'])('returns a retriable 409 for transaction barrier %s instead of a 500', async (code) => {
    mockCatalogGuard.mockRejectedValueOnce(Object.assign(new Error('transaction coordination failed'), { code }));
    const response = await POST(req('POST', VALID_CREATE));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'catalog_write_busy' });
    expect(mockCreate).not.toHaveBeenCalled();
});
