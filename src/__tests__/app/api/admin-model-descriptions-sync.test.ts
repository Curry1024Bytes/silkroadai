import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const mockResolveAdmin = vi.fn();
const mockFindGroups = vi.fn();
const mockFindMany = vi.fn();
const mockUpdate = vi.fn();
const mockAssertWritable = vi.fn();
const mockGetChannel = vi.fn();
const fetchMock = vi.fn();

vi.mock('@/lib/admin/auth', () => ({ resolveAdmin: (...args: unknown[]) => mockResolveAdmin(...args) }));
vi.mock('@/lib/admin-auth', () => ({
    unauthorizedResponse: () => NextResponse.json({ error: 'unauthorized' }, { status: 401 }),
}));
vi.mock('@/lib/admin/pricing-publish-lock', async () => ({
    ...(await vi.importActual<typeof import('@/lib/admin/pricing-publish-lock')>('@/lib/admin/pricing-publish-lock')),
    assertPricingCatalogWritable: (...args: unknown[]) => mockAssertWritable(...args),
}));
vi.mock('@/lib/newapi/client', () => ({ getChannelStrict: (...args: unknown[]) => mockGetChannel(...args) }));
vi.mock('@/lib/db', () => ({
    prisma: {
        channelGroup: { findMany: (...args: unknown[]) => mockFindGroups(...args) },
        $transaction: async (callback: (tx: unknown) => unknown) =>
            callback({
                catalogModel: {
                    findMany: (...args: unknown[]) => mockFindMany(...args),
                    update: (...args: unknown[]) => mockUpdate(...args),
                },
            }),
    },
}));

import { POST } from '@/app/api/admin/models/descriptions/sync/route';

function request() {
    return new NextRequest('https://portal.test/api/admin/models/descriptions/sync', { method: 'POST' });
}

const officialModel = 'doubao-seedance-2-0-260128';
const officialSku = 'artsdance-2-0-pro-261101';
const specialSku = 'sd-2.5-1080P';

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('NEWAPI_BASE_URL', 'http://new-api.test');
    mockResolveAdmin.mockResolvedValue({ role: 'superadmin', tenant_id: null });
    mockAssertWritable.mockResolvedValue(undefined);
    mockFindGroups.mockResolvedValue([
        { key: 'special', newapi_group: 'SD特惠', newapi_channel_ids: [21] },
        { key: 'official', newapi_group: 'SD官转', newapi_channel_ids: [13] },
    ]);
    mockGetChannel.mockResolvedValue({
        id: 13,
        base_url: 'https://token.xinhankr.com',
        models: officialModel,
        model_mapping: JSON.stringify({ [officialModel]: officialSku }),
    });
    mockFindMany.mockResolvedValue([
        { id: 'gpt', slug: 'gpt-5.5', upstream_map: {}, upstream_description: 'new-api GPT' },
        {
            id: 'sd',
            slug: specialSku,
            upstream_map: { special: { channel_id: 21, upstream_model: specialSku } },
            upstream_description: null,
            description_override: 'local edit',
        },
        {
            id: 'seedance',
            slug: officialModel,
            upstream_map: { official: { channel_id: 13, upstream_model: officialModel } },
            upstream_description: null,
        },
    ]);
    fetchMock.mockImplementation(async (url: URL) => {
        switch (url.origin) {
            case 'https://www.aigasapi.com':
                return Response.json({
                    success: true,
                    data: [
                        { model_name: specialSku, description: ' AIGAS SD SKU\n第二行 ' },
                        { model_name: officialModel, description: 'Wrong supplier Seedance' },
                    ],
                });
            case 'https://token.xinhankr.com':
                return Response.json({
                    models: [
                        { model_id: officialSku, description: '', model_description: 'Supplier official copy' },
                        { model_id: officialModel, description: 'Wrong xinhankr SKU' },
                    ],
                });
            default:
                return Response.json({
                    success: true,
                    data: [
                        { model_name: 'gpt-5.5', description: 'new-api GPT' },
                        { model_name: specialSku, description: 'new-api SD' },
                    ],
                });
        }
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe('POST /api/admin/models/descriptions/sync', () => {
    it('uses each group’s supplier, preserves original text and writes only changed upstream descriptions', async () => {
        const response = await POST(request());
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
            success: true,
            count: 2,
            specialMatched: 1,
            officialMatched: 1,
            unavailable: [],
        });
        expect(mockUpdate.mock.calls.map(([args]) => args)).toEqual([
            { where: { id: 'sd' }, data: { upstream_description: ' AIGAS SD SKU\n第二行 ' } },
            { where: { id: 'seedance' }, data: { upstream_description: 'Supplier official copy' } },
        ]);
    });

    it('keeps the previous official description on channel read failure and reports the partial sync', async () => {
        mockGetChannel.mockRejectedValue(new Error('channel unavailable'));
        const response = await POST(request());
        await expect(response.json()).resolves.toMatchObject({
            count: 1,
            officialMatched: 0,
            unavailable: ['SD官转'],
        });
        expect(mockUpdate).toHaveBeenCalledTimes(1);
    });

    it('does not substitute a different model when the official supplier has no copy for the mapped revision', async () => {
        mockGetChannel.mockResolvedValue({
            id: 13,
            base_url: 'https://token.xinhankr.com',
            models: officialModel,
            model_mapping: { [officialModel]: 'artsdance-2-0-pro-260801' },
        });
        const response = await POST(request());
        await expect(response.json()).resolves.toMatchObject({ count: 1, officialMatched: 0 });
        expect(mockUpdate).toHaveBeenCalledTimes(1);
    });

    it('requires superadmin before making upstream requests', async () => {
        mockResolveAdmin.mockResolvedValue(null);
        expect((await POST(request())).status).toBe(401);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
