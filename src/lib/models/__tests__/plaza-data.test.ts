import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserCatalog } from '../catalog-browser-types';
import { compareCell, saleCells } from '@/lib/price-library/specs';
import { filterAndSortModels } from '@newapi/features/pricing/lib/filters';
const loadCatalog = vi.fn();
const editions = vi.fn();
vi.mock('@/lib/price-library/store', () => ({ publicEditions: (...args: unknown[]) => editions(...args) }));
const fetchMock = vi.fn();
vi.mock('../catalog-browser', () => ({ loadBrowserCatalog: (...args: unknown[]) => loadCatalog(...args) }));
import { adaptPlazaCatalog, loadPlazaData } from '../plaza-data';
import { tariffLabel } from '../tariff-display';
const catalog: BrowserCatalog = {
    tiers: [{ key: 'retail', label: '标准档', isDefault: true }],
    models: [
        {
            slug: 'gpt-5.5',
            pricesByTier: { retail: { input_cny_per_1m: 0, output_cny_per_1m: 3.6, per_image_cny: null } },
        },
    ],
};
beforeEach(() => {
    editions.mockResolvedValue(null);
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    loadCatalog.mockResolvedValue(catalog);
});
afterEach(() => vi.unstubAllGlobals());
describe('Portal plaza data boundary', () => {
    it('enriches matching models while excluding upstream catalog entries, pricing, internal groups and expressions', () => {
        const data = adaptPlazaCatalog(catalog, {
            success: true,
            vendors: [{ id: 99, name: 'OpenAI', icon: 'OpenAI' }],
            data: [
                {
                    model_name: 'gpt-5.5',
                    vendor_id: 99,
                    description: 'Verified description',
                    model_price: 999,
                    model_ratio: 999,
                    enable_groups: ['secret'],
                    billing_expr: 'secret()',
                    context_length: 272000,
                    supported_endpoint_types: ['openai'],
                },
                { model_name: 'hidden-model' },
            ],
            supported_endpoint: {
                openai: { path: '/v1/chat/completions', method: 'POST' },
                admin: { path: '/api/user' },
            },
            group_ratio: { secret: 0.01 },
            usable_group: { secret: { ratio: 0.01 } },
            auto_groups: ['secret'],
        });
        expect(data.data.map((model) => model.model_name)).toEqual(['gpt-5.5']);
        expect(data.data[0]).toMatchObject({
            description: 'Verified description',
            context_length: 272000,
            enable_groups: ['retail'],
            portal: { pricesByTier: catalog.models[0].pricesByTier },
        });
        expect(data.data[0]).not.toHaveProperty('model_ratio');
        expect(data.data[0]).not.toHaveProperty('model_price');
        expect(data.data[0]).not.toHaveProperty('billing_expr');
        expect(data.group_ratio).toEqual({});
        expect(data.auto_groups).toEqual([]);
        expect(JSON.stringify(data)).not.toContain('secret');
        expect(JSON.stringify(data)).not.toContain('hidden-model');
        expect(data.supported_endpoint).toEqual({ openai: { path: '/v1/chat/completions', method: 'POST' } });
    });
    it('summarizes only exact per-model partner rates and never inherits a platform ratio or prices an absent quote', () => {
        const tier = catalog.tiers[0];
        const rates = [0.528, 0.414, 0.414, 1, undefined, undefined];
        const data = adaptPlazaCatalog(
            {
                tiers: [
                    { ...tier, multiplier: 0.16 },
                    { key: 'hidden', label: 'unused', isDefault: false, multiplier: 0.32 },
                ],
                models: rates.map((ratio, i): BrowserCatalog['models'][number] => ({
                    slug: 'gpt-5.' + i,
                    pricesByTier: i === 5 ? { retail: null } : catalog.models[0].pricesByTier,
                    multipliersByTier: ratio == null ? {} : { retail: ratio },
                })),
            },
            null,
        );
        expect(data.group_ratio).toEqual({});
        expect(data.portal_tiers).toEqual([{ ...tier, multipliers: [0.414, 0.528, 1], billingUnits: ['token'] }]);
        expect(tariffLabel(data.portal_tiers![0])).toBe('×0.414–×1');
        const tiers = new Map(data.data.map((m) => [m.model_name, m.portal!.tiers]));
        expect(tiers.get('gpt-5.0')).toEqual([{ ...tier, multiplier: 0.528, billingUnits: ['token'] }]);
        expect(tiers.get('gpt-5.3')).toEqual([{ ...tier, multiplier: 1, billingUnits: ['token'] }]);
        expect(tiers.get('gpt-5.4')).toEqual([{ ...tier, billingUnits: ['token'] }]);
        expect(tiers.get('gpt-5.5')).toEqual([tier]);
    });
    it('keeps a neutral group multiplier visible while model details retain their actual billing units', () => {
        const tier = catalog.tiers[0];
        const empty = { input_cny_per_1m: null, output_cny_per_1m: null, per_image_cny: null };
        const data = adaptPlazaCatalog(
            {
                tiers: [{ ...tier, multiplier: 1 }],
                models: [
                    catalog.models[0],
                    {
                        slug: 'sd-2-mini',
                        pricesByTier: {
                            retail: {
                                ...empty,
                                billing_details: {
                                    version: 1,
                                    mode: 'media',
                                    unit: 'cny_per_second',
                                    default_price: null,
                                    resolution_prices: { '480p': 0.5 },
                                },
                            },
                        },
                    },
                    {
                        slug: 'seedance2.0-pro-720p',
                        pricesByTier: {
                            retail: {
                                ...empty,
                                billing_details: {
                                    version: 1,
                                    mode: 'video_token',
                                    unit: 'cny_per_million_tokens',
                                    cells: [{ resolution: '720p', video_input: 'none', price: 12 }],
                                },
                            },
                        },
                    },
                    { slug: 'dall-e', pricesByTier: { retail: { ...empty, per_image_cny: 0.2 } } },
                    { slug: 'audio', pricesByTier: { retail: { ...empty, per_image_cny: 0.04 } } },
                ],
            },
            null,
        );
        expect(data.portal_tiers).toEqual([
            { ...tier, multiplier: 1, billingUnits: ['call', 'image', 'second', 'token'] },
        ]);
        expect(tariffLabel(data.portal_tiers![0])).toBe('×1');
        expect(Object.fromEntries(data.data.map((v) => [v.model_name, tariffLabel(v.portal!.tiers[0])]))).toEqual({
            'gpt-5.5': '×1',
            'sd-2-mini': '×1',
            'seedance2.0-pro-720p': '×1',
            'dall-e': '×1',
            audio: '×1',
        });
    });
    it('keeps owner and retail queries separate for the same viewer', async () => {
        const site = { tenantId: 'partner-a' } as NonNullable<Parameters<typeof loadPlazaData>[1]>;
        const viewer = { id: 'viewer' };
        const retail = await loadPlazaData(viewer, site);
        const owner = await loadPlazaData(viewer, { ...site, forOwner: true });
        expect(owner.portal_viewer_key).not.toEqual(retail.portal_viewer_key);
        expect(loadCatalog).toHaveBeenLastCalledWith(
            'viewer',
            expect.objectContaining({ partner: { ...site, forOwner: true } }),
        );
    });
    it('preserves missing prices and rejects metadata endpoint URLs outside customer paths', () => {
        const missing = { ...catalog, models: [{ slug: 'gpt-5.5', pricesByTier: { retail: null } }] };
        const data = adaptPlazaCatalog(missing, {
            success: true,
            data: [{ model_name: 'gpt-5.5', supported_endpoint_types: ['openai'] }],
            supported_endpoint: { openai: { path: 'https://upstream.test/v1/chat/completions' } },
        });
        expect(data.data[0].portal?.pricesByTier.retail).toBeNull();
        expect(data.supported_endpoint).toEqual({});
        expect(data.data[0].supported_endpoint_types).toEqual([]);
    });
    it('exposes the six Wan 3.0 official SKUs with fixed-second video pricing and the Portal video endpoint', () => {
        const pricesByTier = {
            retail: {
                input_cny_per_1m: null,
                output_cny_per_1m: null,
                per_image_cny: null,
                billing_details: {
                    version: 1,
                    mode: 'media',
                    unit: 'cny_per_second',
                    default_price: 1.2,
                    resolution_prices: {},
                },
            },
        } as const;
        const wanSkus = ['480p', '720p', '1080p', '480p-prime', '720p-prime', '1080p-prime'].map(
            (sku) => `wan3.0-${sku}-官方版`,
        );
        const otherSku = 'wan3.0-1440p-官方版';
        const slugs = [...wanSkus, otherSku];
        const data = adaptPlazaCatalog(
            { ...catalog, models: slugs.map((slug) => ({ slug, pricesByTier })) },
            {
                success: true,
                data: slugs.map((model_name) => ({ model_name, supported_endpoint_types: ['openai'] })),
                supported_endpoint: {
                    openai: { path: '/v1/chat/completions' },
                    'openai-video': { path: '/v1/video/generations' },
                },
            },
        );
        expect(data.supported_endpoint['openai-video']).toEqual({ path: '/v1/videos', method: 'POST' });
        expect(data.data).toMatchObject([
            ...wanSkus.map((slug) => ({
                model_name: slug,
                tags: '视频',
                supported_endpoint_types: ['openai-video'],
                portal: { type: 'video', pricesByTier },
            })),
            { model_name: otherSku, supported_endpoint_types: ['openai'] },
        ]);
    });
    it('prioritizes a local description edit and preserves the stored upstream copy verbatim', () => {
        const upstreamDescription = `  Stored upstream copy\n${'a'.repeat(10_010)}\n`;
        const metadata = {
            success: true,
            data: [{ model_name: 'gpt-5.5', description: 'Live new-api copy' }],
        };
        const describedCatalog: BrowserCatalog = {
            ...catalog,
            models: [
                {
                    ...catalog.models[0],
                    upstreamDescription,
                    descriptionOverride: 'Local edited copy',
                },
            ],
        };
        const overridden = adaptPlazaCatalog(describedCatalog, metadata);
        expect(overridden.data[0].description).toBe('Local edited copy');

        const following = adaptPlazaCatalog(
            { ...describedCatalog, models: [{ ...describedCatalog.models[0], descriptionOverride: undefined }] },
            metadata,
        );
        expect(following.data[0].description).toBe(upstreamDescription);
        expect(adaptPlazaCatalog(catalog, metadata).data[0].description).toBe('Live new-api copy');
    });
    it('adds SD 特惠 category tags and derives video examples from published specifications', () => {
        vi.stubEnv('PORTAL_SD_EXPANDED_MODELS_ENABLED', 'true');
        try {
            const sdCatalog: BrowserCatalog = {
                tiers: [{ key: 'sd', label: 'SD特惠', isDefault: false }],
                models: [
                    ['sd-2.5', '4k'],
                    ['sd-2.0-fast-官方版', '720p'],
                    ['sd-2.5-限时特价', '480p'],
                ].map(([slug, resolution]) => ({
                    slug,
                    pricesByTier: {
                        sd: {
                            input_cny_per_1m: null,
                            output_cny_per_1m: null,
                            per_image_cny: null,
                            billing_details: {
                                version: 1,
                                mode: 'media',
                                unit: 'cny_per_second',
                                default_price: null,
                                resolution_prices: { [resolution]: 1.2 },
                            },
                        },
                    },
                })),
            };
            const data = adaptPlazaCatalog(sdCatalog, null);
            expect(data.supported_endpoint['openai-video']).toEqual({ path: '/v1/videos', method: 'POST' });
            expect(data.data.map((item) => item.tags?.split(',').at(-1))).toEqual(['活动区', '官方版', '限时特价']);
            expect(data.data.map((item) => item.portal?.sdVideoRequest)).toEqual([
                { resolution: '4k', duration: 4 },
                { resolution: '720p', duration: 5 },
                { resolution: '480p', duration: 4 },
            ]);
            for (const item of data.data) {
                expect(item.enable_groups).toEqual(['sd']);
                expect(item.supported_endpoint_types).toEqual(['openai-video']);
            }
            const officials = filterAndSortModels(data.data, {
                search: '',
                vendor: 'all',
                group: 'sd',
                quotaType: 'all',
                endpointType: 'all',
                tag: '官方版',
                sortBy: 'price-low',
            });
            expect(officials.map((item) => item.model_name)).toEqual(['sd-2.0-fast-官方版']);
        } finally {
            vi.unstubAllEnvs();
        }
    });
    it('projects only applicable published prices and fills absent metadata without overriding native fields', async () => {
        editions.mockResolvedValue({
            usdCny: null,
            editions: new Map([
                [
                    'gpt-5.5',
                    {
                        currency: 'USD',
                        rates: { 'token::input': 3, 'cny_per_image::1K': 29 },
                        sources: { 'token::input': 'both', 'cny_per_image::1K': 'manual' },
                        metadata: { context_length: 8000, max_output_tokens: 4000, capabilities: ['reasoning'] },
                        actor: 'hidden-actor',
                        reviewedAt: '2026-12-14T00:00:00.000Z',
                    },
                ],
            ]),
        });
        fetchMock.mockResolvedValueOnce(
            Response.json({
                success: true,
                data: [{ model_name: 'gpt-5.5', context_length: 16000, capabilities: ['tools'] }],
            }),
        );
        const result = await loadPlazaData(null);
        expect(result.data[0]).toMatchObject({
            context_length: 16000,
            max_output_tokens: 4000,
            capabilities: ['tools'],
            portal: { reference: { rates: { 'token::input': 3 } } },
        });
        expect(JSON.stringify(result)).not.toMatch(/hidden-actor|cny_per_image/);
    });
    it('shares only matching public reference items and computes savings against each partner’s retail quote', async () => {
        editions.mockResolvedValue({
            usdCny: 2,
            editions: new Map([
                [
                    'gpt-5.5',
                    {
                        currency: 'USD',
                        rates: { 'token::input': 5, 'token::output': 30, 'token:> 200,000:input': 10 },
                        sources: { 'token::input': 'both', 'token::output': 'base', 'token:> 200,000:input': 'manual' },
                        metadata: { context_length: 77777 },
                        actor: 'internal-actor',
                        reviewedAt: '2026-12-14T00:00:00.000Z',
                    },
                ],
            ]),
        });
        for (const [tenantId, sale, saving] of [
            ['partner-a', 2, 80],
            ['partner-b', 5, 50],
        ] as const) {
            const quote = { input_cny_per_1m: sale, output_cny_per_1m: null, per_image_cny: null };
            loadCatalog.mockResolvedValueOnce({
                ...catalog,
                models: [{ slug: 'gpt-5.5', pricesByTier: { retail: quote } }],
            });
            const site = { tenantId } as NonNullable<Parameters<typeof loadPlazaData>[1]>;
            const data = await loadPlazaData({ id: 'viewer' }, site);
            expect(loadCatalog).toHaveBeenLastCalledWith('viewer', expect.objectContaining({ partner: site }));
            expect(editions).toHaveBeenLastCalledWith(['gpt-5.5']);
            expect(data.portal_viewer_key).toBe(`${tenantId}:viewer`);
            const portal = data.data[0].portal!;
            expect(portal.pricesByTier).toEqual({ retail: quote });
            expect(portal.reference?.rates).toEqual({ 'token::input': 5 });
            expect(portal.reference?.sources).toEqual({ 'token::input': 'both' });
            expect(compareCell(saleCells(portal.pricesByTier.retail!, false)[0], portal.reference!)).toMatchObject({
                cny: 10,
                saving,
            });
            expect(JSON.stringify(data)).not.toMatch(/internal-actor|77777|token::output|200,000/);
        }
    });
    it('does not load the library for a partner with no visible models', async () => {
        loadCatalog.mockResolvedValueOnce({ tiers: [], models: [] });
        const data = await loadPlazaData(null, { tenantId: 'empty' } as NonNullable<
            Parameters<typeof loadPlazaData>[1]
        >);
        expect(data.data).toEqual([]);
        expect(editions).not.toHaveBeenCalled();
    });
    it('retains the public price when the optional display library fails', async () => {
        editions.mockRejectedValueOnce(new Error('offline'));
        const result = await loadPlazaData(null);
        expect(result.data[0].portal?.pricesByTier).toEqual(catalog.models[0].pricesByTier);
        expect(result.data[0].portal?.reference).toBeUndefined();
    });
    it('uses the customer for catalog pricing and forwards identity only to optional descriptive metadata', async () => {
        const customer = { id: 'a', newapi_user_id: 12, newapi_access_token: 'test-token' };
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: [] })));
        const data = await loadPlazaData(customer);
        expect(loadCatalog).toHaveBeenCalledWith('a', {
            includePriceBreakdown: true,
            useNewApiGroupNames: true,
            partner: null,
        });
        expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ Authorization: 'test-token', 'New-Api-User': '12' });
        expect(data.data[0].portal?.pricesByTier.retail?.input_cny_per_1m).toBe(0);
        expect(data.portal_viewer_key).toBe('a');
    });
    it('does not replace a dedicated-price failure with public upstream prices', async () => {
        loadCatalog.mockRejectedValueOnce(new Error('Cannot verify dedicated customer price'));
        await expect(loadPlazaData({ id: 'a' })).rejects.toThrow('Cannot verify');
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it('retains verified tariffs when optional metadata is unavailable without inventing capabilities', async () => {
        fetchMock.mockRejectedValueOnce(new Error('offline'));
        const data = await loadPlazaData(null);
        expect(data.data[0].portal?.pricesByTier).toEqual(catalog.models[0].pricesByTier);
        expect(data.data[0].description).toBeUndefined();
        expect(data.data[0].context_length).toBeUndefined();
        expect(data.data[0].capabilities).toBeUndefined();
        expect(data.data[0].supported_endpoint_types).toEqual([]);
    });
    it('shows the exact Seedance call SKU on the video endpoint with per-request pricing', () => {
        const slug = 'sd-2.5-480-fixed';
        const pricesByTier = {
            retail: {
                input_cny_per_1m: null,
                output_cny_per_1m: null,
                per_image_cny: null,
                billing_details: {
                    version: 1,
                    mode: 'media',
                    unit: 'cny_per_request',
                    default_price: 2.4,
                    resolution_prices: {},
                },
            },
        } as const;
        const data = adaptPlazaCatalog(
            { ...catalog, models: [{ slug, pricesByTier }] },
            {
                success: true,
                data: [{ model_name: slug, supported_endpoint_types: ['openai'] }],
                supported_endpoint: { openai: { path: '/v1/chat/completions' } },
            },
        );
        expect(data.supported_endpoint['openai-video']).toEqual({ path: '/v1/videos', method: 'POST' });
        expect(data.data).toMatchObject([
            {
                model_name: slug,
                tags: '视频',
                supported_endpoint_types: ['openai-video'],
                portal: { type: 'video', pricesByTier, sdVideoRequest: { resolution: '480p', duration: 4 } },
            },
        ]);
        const requiredImage = adaptPlazaCatalog(
            { ...catalog, models: [{ slug: 'sd-2.0-720-900', pricesByTier }] },
            null,
        );
        expect(requiredImage.data[0].portal?.sdVideoRequest).toMatchObject({
            resolution: '720p',
            duration: 15,
            images: [expect.stringMatching(/^https:/)],
        });
    });
});
