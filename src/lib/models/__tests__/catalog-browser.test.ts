import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TieredPricingDetails } from '@/lib/admin/pricing-publish-types';
import { BASE_FX, readBasePrice } from '@/lib/admin/pricing-simple-core';
import { computeVideoQuote, videoQuoteCostConfig } from '@/lib/admin/pricing-video-quote';
import { flattenBase } from '@/lib/customer-pricing/math';
import { VIDEO_TOKEN_COMBOS } from '@/lib/admin/pricing-video-token-expression';
import type { TierPricing } from '@/lib/models/machine-catalog';
import type { PartnerPriceDisplay } from '@/lib/partner/display-pricing';

const mockCallRetail = vi.fn();
vi.mock('@/lib/admin/aigas-seedance-call-retail', () => ({
    loadAigasSeedanceCallRetail: (...args: unknown[]) => mockCallRetail(...args),
}));

const mockModels = vi.fn();
const mockGroups = vi.fn();
const mockCostRules = vi.fn();
const mockMultipliers = vi.fn();
const mockGetOption = vi.fn();
const mockGetPricingPublishOptions = vi.fn();
const mockReferences = vi.fn();
vi.mock('@/lib/db', () => ({
    prisma: {
        customerOfficialReference: { findMany: (...args: unknown[]) => mockReferences(...args) },
        customerOfficialPriceRule: { count: async () => 0, findMany: async () => [] },
        catalogModel: { findMany: (...args: unknown[]) => mockModels(...args) },
        channelGroup: { findMany: (...args: unknown[]) => mockGroups(...args) },
        pricingCostRule: { findMany: (...args: unknown[]) => mockCostRules(...args) },
    },
}));
vi.mock('@/lib/newapi/client', () => ({
    getOption: (...args: unknown[]) => mockGetOption(...args),
    getPricingPublishOptions: (...args: unknown[]) => mockGetPricingPublishOptions(...args),
}));
vi.mock('@/lib/newapi/user-tier-multiplier', () => ({
    listUserTierMultipliers: (...args: unknown[]) => mockMultipliers(...args),
}));

import { loadBrowserCatalog } from '../catalog-browser';

const platform = '00000000-0000-0000-0000-000000000001';
const past = new Date('2025-01-01T00:00:00Z');
const price = (tier: string, input: number | string | null = 1, output: number | null = 5) => ({
    tier,
    input_cny_per_1m: input,
    output_cny_per_1m: output,
    per_image_cny: null as number | null,
    billing_details: null as unknown,
    effective_from: past,
    cost_cny_per_1m: 0.01,
});
const group = (key: string, channel: number, extra: Record<string, unknown> = {}) => ({
    key,
    display_name: `Label ${key}`,
    newapi_group: `billing-${key}`,
    newapi_channel_ids: [channel],
    billing_unit: 'token',
    is_default: key === 'sale',
    enabled: true,
    tier_level: channel,
    tenant_id: platform,
    ...extra,
});
const model = (slug: string, upstream_map: unknown, prices = [price('sale')]) => ({
    id: slug,
    slug,
    upstream_map,
    prices,
    tenant_id: platform,
    enabled: true,
    upstream_description: null as string | null,
    description_override: null as string | null,
});
const route = (channel_id: number) => ({ channel_id, upstream_model: 'internal-provider-name' });

function partnerDisplay(openTiers: string[], quotes: Array<[string, string, TierPricing]> = []): PartnerPriceDisplay {
    const prices = new Map(quotes.map(([slug, tier, pricing]) => [`${slug}\u0000${tier}`, pricing]));
    return {
        tenantId: 'partner',
        openTiers: new Set(openTiers),
        openGroups: new Set(),
        models: { openTiers: new Set(openTiers), prices, ratios: new Map(), configured: new Set(prices.keys()) },
    };
}

function videoRuleFixture(groupRatio = 0.16) {
    const official = VIDEO_TOKEN_COMBOS.map((combo, index) => ({ ...combo, price: 31 + index * 3 }));
    const config = videoQuoteCostConfig({ official, buy_discount: 0.5, sell_discount: 0.75 });
    const quote = computeVideoQuote({ official, buy_discount: 0.5, sell_discount: 0.75 }, BASE_FX, groupRatio);
    const cells = quote.map(({ resolution, video_input, actual }) => ({ resolution, video_input, price: actual }));
    const slug = 'seedance2.0-pro-720p';
    const mapping = { channel_id: 1, upstream_model: 'internal-provider-name' };
    const row = {
        tier: 'sale',
        ...mapping,
        config,
        model: { slug },
    };
    const videoCatalogPrice = {
        ...price('sale', null, null),
        billing_details: {
            version: 1,
            mode: 'video_token',
            unit: 'cny_per_million_tokens',
            cells,
        },
    };
    return { slug, official, config, quote, cells, row, videoCatalogPrice };
}

/** Let adversarial fixture rows reach the loader only if its DB scope admits them. */
function catalogFixture(rows: ReturnType<typeof model>[], groups = [group('sale', 1), group('premium', 2)]) {
    mockModels.mockImplementation(async (query) =>
        rows
            .filter((row) => row.tenant_id === query.where.tenant_id && row.enabled === query.where.enabled)
            .map((row) => ({
                ...row,
                prices: row.prices
                    .filter((entry) => entry.effective_from <= query.select.prices.where.effective_from.lte)
                    .sort((a, b) => b.effective_from.getTime() - a.effective_from.getTime()),
            })),
    );
    mockGroups.mockImplementation(async (query) =>
        groups.filter((row) => row.tenant_id === query.where.tenant_id && row.enabled === query.where.enabled),
    );
}

const conditionalDetails: TieredPricingDetails = {
    version: 1,
    mode: 'tiered_token',
    unit: 'cny_per_million_tokens',
    semantics: 'whole_request',
    tiers: [
        {
            name: 'base',
            min_input_tokens: null,
            max_input_tokens: 272000,
            min_inclusive: false,
            max_inclusive: false,
            rates: { input: 0.8, output: 4.8, cache_read: 0.000000384, cache_write: 0, cache_write_1h: 0.32 },
        },
        {
            name: 'long',
            min_input_tokens: 272000,
            max_input_tokens: null,
            min_inclusive: true,
            max_inclusive: false,
            rates: { input: 1.6, output: 7.2, cache_read: 0.000000768, cache_write: 0, cache_write_1h: 0.64 },
        },
    ],
};

beforeEach(() => {
    vi.clearAllMocks();
    mockMultipliers.mockReset().mockResolvedValue([]);
    mockGetOption.mockReset().mockResolvedValue(JSON.stringify({ 'billing-sale': 0.16, 'billing-premium': 0.5 }));
    mockReferences.mockReset().mockResolvedValue([]);
    mockGetPricingPublishOptions.mockReset().mockResolvedValue(null);
    mockCostRules.mockReset().mockResolvedValue([]);
    catalogFixture([]);
});

describe('loadBrowserCatalog partner quotes', () => {
    it('hides all models and tiers until the partner has an effective retail price', async () => {
        catalogFixture([model('claude-opus', { sale: route(1) })]);
        expect(await loadBrowserCatalog('partner-customer', { partner: partnerDisplay(['sale']) })).toEqual({
            models: [],
            tiers: [],
        });
        expect(mockMultipliers).not.toHaveBeenCalled();
    });

    it('shows only matching model-tier quotes and hides tiers without a visible model', async () => {
        catalogFixture([
            model('claude-opus', { sale: route(1), premium: route(2) }, [price('sale'), price('premium')]),
            model('claude-sonnet', { premium: route(2) }, [price('premium')]),
        ]);
        const quote = { input_cny_per_1m: 0, output_cny_per_1m: 12, per_image_cny: null };
        const partner = partnerDisplay(
            ['sale', 'premium'],
            [
                ['claude-opus', 'sale', quote],
                ['removed-model', 'premium', quote],
            ],
        );
        expect(await loadBrowserCatalog('partner-customer', { partner })).toEqual({
            models: [{ slug: 'claude-opus', pricesByTier: { sale: quote }, multipliersByTier: {} }],
            tiers: [{ key: 'sale', label: 'Label sale', isDefault: true }],
        });
        expect(mockMultipliers).not.toHaveBeenCalled();
    });
});

describe('loadBrowserCatalog memberships and retail prices', () => {
    it('keeps unverified local bases out of price-library publication and fails closed on a failed lookup', async () => {
        catalogFixture([model('gpt-5.5', { sale: route(1) })]);
        mockReferences.mockResolvedValue([{ model_id: 'gpt-5.5', tier_key: 'sale', shape: 'legacy', cells: [] }]);
        const options = { includePriceBreakdown: true, forPriceReview: true };
        const review = await loadBrowserCatalog(undefined, options);
        expect(review.models[0].hasLocalReference).toBe(true);
        expect(review.models[0].breakdownByTier?.sale?.base).toBeUndefined();
        mockReferences.mockRejectedValue(new Error('unavailable'));
        await expect(loadBrowserCatalog(undefined, options)).rejects.toThrow('unavailable');
        const publicData = await loadBrowserCatalog(undefined, { includePriceBreakdown: true });
        expect(publicData.models[0]).not.toHaveProperty('hasLocalReference');
        expect(publicData.models[0].pricesByTier.sale?.input_cny_per_1m).toBe(1);
    });

    it('exposes a verified dynamic price breakdown without revealing the source mapping or billing expression', async () => {
        const name = 'claude-fable-5';
        const publicPrice = {
            ...price('sale', BASE_FX, 5 * BASE_FX),
            billing_details: {
                version: 1,
                mode: 'tiered_token',
                unit: 'cny_per_million_tokens',
                semantics: 'whole_request',
                tiers: [
                    {
                        name: 'standard',
                        min_input_tokens: null,
                        max_input_tokens: null,
                        min_inclusive: false,
                        max_inclusive: false,
                        rates: {
                            input: BASE_FX,
                            output: 5 * BASE_FX,
                            cache_read: 0.1 * BASE_FX,
                            cache_write: 1.25 * BASE_FX,
                            cache_write_1h: 2 * BASE_FX,
                        },
                    },
                ],
            },
        };
        const options = {
            GroupRatio: '{"billing-sale":0.1}',
            ModelPrice: '{}',
            'billing_setting.billing_mode': '{"internal-provider-name":"tiered_expr"}',
            'billing_setting.billing_expr': JSON.stringify({
                'internal-provider-name': 'tier("standard", p * 10 + c * 50 + cr * 1 + cc * 12.5 + cc1h * 20)',
            }),
        };
        catalogFixture([model(name, { sale: route(1) }, [publicPrice])]);
        mockGetPricingPublishOptions.mockResolvedValue(options);
        const load = () => loadBrowserCatalog(undefined, { includePriceBreakdown: true });
        const noReference = await load();
        expect(noReference.models[0].breakdownByTier?.sale).toEqual({ dynamic: true });
        const rawPrice = readBasePrice(options, 'internal-provider-name')!;
        const flat = flattenBase(rawPrice, BASE_FX);
        mockReferences.mockResolvedValue([
            {
                model_id: name,
                tier_key: 'sale',
                shape: flat.shape,
                cells: flat.cells.map(({ key, amount }) => ({ key, official_cny: amount * 2 })),
            },
        ]);
        const matched = await load();
        expect(matched.models[0].breakdownByTier?.sale).toMatchObject({
            dynamic: true,
            groupMultiplier: 0.05,
            base: { input_cny_per_1m: 20 * BASE_FX, output_cny_per_1m: 100 * BASE_FX },
        });
        expect(JSON.stringify(matched)).not.toMatch(/internal-provider-name|billing-sale|billing_expr/);

        mockGetPricingPublishOptions.mockResolvedValue({ ...options, GroupRatio: '{"billing-sale":0.2}' });
        const mismatch = await load();
        expect(mismatch.models[0].breakdownByTier).toBeUndefined();
        expect(mismatch.models[0].pricesByTier).toEqual(matched.models[0].pricesByTier);

        mockGetPricingPublishOptions.mockRejectedValue(new Error('temporary read failure'));
        const unavailable = await load();
        expect(unavailable.models[0]).toEqual(mismatch.models[0]);
    });

    it('keeps resolution/second quotes visible when there is no scalar price', async () => {
        catalogFixture([
            model('video-test', { sale: route(1) }, [
                {
                    ...price('sale', null, null),
                    billing_details: {
                        version: 1,
                        mode: 'media',
                        unit: 'cny_per_second',
                        default_price: null,
                        resolution_prices: { '1080p': 1.5 },
                    },
                },
            ]),
        ]);
        const result = await loadBrowserCatalog();
        expect(result.models[0].pricesByTier.sale).toMatchObject({
            input_cny_per_1m: null,
            per_image_cny: null,
            billing_details: { unit: 'cny_per_second', resolution_prices: { '1080p': 1.5 } },
        });
    });
    it('can show actual new-api group names with the same tier keys and prices', async () => {
        catalogFixture(
            [model('sd-2-vip-720', { sale: route(1), premium: route(2) }, [price('sale'), price('premium')])],
            [
                group('sale', 1, { newapi_group: 'SD特惠', display_name: '按秒计费', billing_unit: 'second' }),
                group('premium', 2, { newapi_group: 'Claude-Kiro高智商99缓', display_name: '企业专用，先测后用' }),
            ],
        );
        const defaultCatalog = await loadBrowserCatalog();
        const plazaCatalog = await loadBrowserCatalog(undefined, { useNewApiGroupNames: true });
        expect(defaultCatalog.tiers.map(({ label }) => label)).toEqual(['按秒计费', '企业专用，先测后用']);
        expect(plazaCatalog.tiers).toEqual([
            { key: 'sale', label: 'SD特惠', description: '按秒计费', isDefault: true },
            { key: 'premium', label: 'Claude-Kiro高智商99缓', description: '企业专用，先测后用', isDefault: false },
        ]);
        expect(plazaCatalog.models).toEqual(defaultCatalog.models);
    });

    it('only shows distinct public group notes, not empty text, repeated names or internal remarks', async () => {
        catalogFixture(
            [model('gpt-5.5', { sale: route(1), premium: route(2), fast: route(3) })],
            [
                group('sale', 1, { display_name: '   ', description: '内部备注' }),
                group('premium', 2, { display_name: '  billing-premium  ' }),
                group('fast', 3, { display_name: '  适合交互式对话。\n优先响应。  ' }),
            ],
        );
        const catalog = await loadBrowserCatalog(undefined, { useNewApiGroupNames: true });
        expect(catalog.tiers.map((tier) => tier.description)).toEqual([
            undefined,
            undefined,
            '适合交互式对话。\n优先响应。',
        ]);
        expect(JSON.stringify(catalog)).not.toContain('内部备注');
    });

    it('keeps platform group ratios separate from verified partner multipliers and never rescales partner quotes', async () => {
        catalogFixture(
            [model('claude-opus', { sale: route(1), premium: route(2) }, [price('sale'), price('premium')])],
            [group('sale', 1), group('premium', 2)],
        );
        mockGetPricingPublishOptions.mockResolvedValue({
            GroupRatio: JSON.stringify({ 'billing-sale': 0.2, 'billing-premium': 0.5 }),
        });

        const catalog = await loadBrowserCatalog(undefined, {
            includePriceBreakdown: true,
            useNewApiGroupNames: true,
        });
        expect(catalog.tiers.map(({ key, multiplier }) => [key, multiplier])).toEqual([
            ['sale', 0.2],
            ['premium', 0.5],
        ]);

        const display = partnerDisplay(
            ['sale'],
            [['claude-opus', 'sale', { input_cny_per_1m: 1, output_cny_per_1m: 5, per_image_cny: null }]],
        );
        display.models.ratios.set('claude-opus\u0000sale', 0.414);
        const partner = await loadBrowserCatalog(undefined, { partner: display, includePriceBreakdown: true });
        expect(partner.tiers).toEqual([{ key: 'sale', label: 'Label sale', isDefault: true }]);
        expect(partner.models[0].multipliersByTier).toEqual({ sale: 0.414 });
        expect(mockGetOption).not.toHaveBeenCalled();
        expect(mockGetPricingPublishOptions).toHaveBeenCalledTimes(1);
        expect(partner.models[0].pricesByTier.sale).toEqual({
            input_cny_per_1m: 1,
            output_cny_per_1m: 5,
            per_image_cny: null,
        });
    });

    it('shows viewer-specific partner coefficients including ×1 without substituting platform ratios', async () => {
        const token = { input_cny_per_1m: 3, output_cny_per_1m: 5, per_image_cny: null };
        const fixed = { input_cny_per_1m: null, output_cny_per_1m: null, per_image_cny: 0.25 };
        const amounts = {
            'claude-a': 0.414,
            'claude-b': 0.528,
            'claude-c': 1,
            'gpt-image': 0.931,
            'audio-call': 1,
        };
        catalogFixture(
            Object.keys(amounts).map((slug) => model(slug, { sale: route(1) })),
            [group('sale', 1, { billing_unit: 'call' })],
        );
        const display = partnerDisplay(
            ['sale'],
            Object.keys(amounts).map((slug) => [
                slug,
                'sale',
                slug.startsWith('gpt-image') || slug.startsWith('audio-') ? fixed : token,
            ]),
        );
        for (const [slug, ratio] of Object.entries(amounts)) display.models.ratios.set(slug + '\u0000sale', ratio);
        const result = await loadBrowserCatalog(undefined, { partner: display, includePriceBreakdown: true });
        expect(result.models.map((m) => m.multipliersByTier)).toEqual([
            { sale: 0.414 },
            { sale: 0.528 },
            { sale: 1 },
            {},
            { sale: 1 },
        ]);
        expect(result.models[3].pricesByTier.sale?.billing_details).toMatchObject({
            unit: 'cny_per_request',
            default_price: 0.25,
        });
        expect(result.models[2].pricesByTier.sale).toEqual(token);
        expect(display.models.prices.get('gpt-image\u0000sale')).toEqual(fixed);
        expect(mockGetOption).not.toHaveBeenCalled();
        expect(mockGetPricingPublishOptions).not.toHaveBeenCalled();
    });
    it('uses configured call/image units on old scalar rows, never inventing a duration or overriding structured rates', async () => {
        const fixed = { ...price('sale', null, null), per_image_cny: 0.24 };
        catalogFixture(
            [
                model('gpt-image', { sale: route(1), other: route(3) }, [fixed, { ...fixed, tier: 'other' }]),
                model('chat', { premium: route(2) }, [{ ...fixed, tier: 'premium' }]),
                model('video', { sale: route(1) }, [
                    {
                        ...fixed,
                        billing_details: {
                            version: 1,
                            mode: 'media',
                            unit: 'cny_per_second',
                            default_price: 0.24,
                            resolution_prices: {},
                        },
                    },
                ]),
            ],
            [
                group('sale', 1, { billing_unit: 'call' }),
                group('premium', 2, { billing_unit: 'image' }),
                group('other', 3, { billing_unit: 'second' }),
            ],
        );
        const { models } = await loadBrowserCatalog(undefined, { includePriceBreakdown: true });
        expect(models[0].pricesByTier.sale?.billing_details?.unit).toBe('cny_per_request');
        expect(models[0].pricesByTier.other?.billing_details).toBeUndefined();
        expect(models[1].pricesByTier.premium?.billing_details?.unit).toBe('cny_per_image');
        expect(models[2].pricesByTier.sale?.billing_details?.unit).toBe('cny_per_second');
    });

    it('keeps the group multiplier visible when the optional pricing snapshot is unavailable', async () => {
        catalogFixture([model('claude-opus', { sale: route(1) }, [price('sale')])], [group('sale', 1)]);
        mockGetPricingPublishOptions.mockResolvedValue(null);
        mockGetOption.mockResolvedValue('{"billing-sale":0.16}');

        const catalog = await loadBrowserCatalog(undefined, {
            includePriceBreakdown: true,
            useNewApiGroupNames: true,
        });

        expect(catalog.tiers).toEqual([
            { key: 'sale', label: 'billing-sale', description: 'Label sale', isDefault: true, multiplier: 0.16 },
        ]);
    });

    it('keeps exact prices isolated for a shared slug and includes linked but unpriced tiers', async () => {
        catalogFixture([
            model('shared', { sale: route(1), premium: route(2) }, [price('sale', 1, 5), price('premium', 3, 15)]),
            model('unpriced', { sale: route(1), premium: route(2) }, [price('premium', 9, 45)]),
            model('premium-only', { premium: route(2) }, [price('sale', 0.1, 0.5), price('premium', 2, 10)]),
        ]);
        const catalog = await loadBrowserCatalog();
        expect(catalog.tiers).toEqual([
            { key: 'sale', label: 'Label sale', isDefault: true },
            { key: 'premium', label: 'Label premium', isDefault: false },
        ]);
        expect(catalog.models).toEqual([
            {
                slug: 'shared',
                pricesByTier: {
                    sale: { input_cny_per_1m: 1, output_cny_per_1m: 5, per_image_cny: null },
                    premium: { input_cny_per_1m: 3, output_cny_per_1m: 15, per_image_cny: null },
                },
            },
            {
                slug: 'unpriced',
                pricesByTier: {
                    sale: null,
                    premium: { input_cny_per_1m: 9, output_cny_per_1m: 45, per_image_cny: null },
                },
            },
            {
                slug: 'premium-only',
                pricesByTier: { premium: { input_cny_per_1m: 2, output_cny_per_1m: 10, per_image_cny: null } },
            },
        ]);
        expect(mockGetOption).not.toHaveBeenCalled();
        expect(mockMultipliers).not.toHaveBeenCalled();
    });

    it('uses only the latest effective price without allowing future or retired prices to create a tier', async () => {
        catalogFixture([
            model('shared', { sale: route(1), premium: route(2), retired: route(3) }, [
                { ...price('sale', 2, 10), effective_from: new Date('2025-03-01') },
                price('sale', 1, 5),
                { ...price('sale', 99, 99), effective_from: new Date('2099-01-01') },
                { ...price('premium', 99, 99), effective_from: new Date('2099-01-01') },
                price('retired', 0.01, 0.01),
            ]),
        ]);
        const catalog = await loadBrowserCatalog();
        expect(catalog.models[0].pricesByTier).toEqual({
            sale: { input_cny_per_1m: 2, output_cny_per_1m: 10, per_image_cny: null },
            premium: null,
        });
        expect(catalog.tiers.map((tier) => tier.key)).toEqual(['sale', 'premium']);
        const query = mockModels.mock.calls[0][0];
        expect(query.select.prices.orderBy).toEqual({ effective_from: 'desc' });
        expect(query.select.prices.where.effective_from.lte).toBeInstanceOf(Date);
    });

    it('excludes hidden, disabled, other-tenant and unmapped models and never selects cost records', async () => {
        catalogFixture(
            [
                model('visible', { sale: route(1), foreign: route(9), disabled: route(8) }),
                model('gpt-5.3-codex-spark', { sale: route(1) }),
                { ...model('disabled', { sale: route(1) }), enabled: false },
                { ...model('foreign', { sale: route(1) }), tenant_id: 'other-tenant' },
                model('unmapped', {}),
            ],
            [
                group('sale', 1),
                group('disabled', 8, { enabled: false }),
                group('foreign', 9, { tenant_id: 'other-tenant' }),
            ],
        );
        const catalog = await loadBrowserCatalog();
        expect(catalog.models.map((entry) => entry.slug)).toEqual(['visible']);
        expect(Object.keys(catalog.models[0].pricesByTier)).toEqual(['sale']);
        expect(catalog.tiers.map((entry) => entry.key)).toEqual(['sale']);
        expect(mockModels.mock.calls[0][0].where).toEqual({ tenant_id: platform, enabled: true });
        expect(mockGroups.mock.calls[0][0].where).toEqual({ tenant_id: platform, enabled: true });
        expect(mockModels.mock.calls[0][0].select.prices.select).toEqual({
            tier: true,
            input_cny_per_1m: true,
            output_cny_per_1m: true,
            per_image_cny: true,
            billing_details: true,
        });
        const payload = JSON.stringify(catalog);
        for (const internal of ['channel_id', 'upstream_model', 'billing-sale', 'cost_cny', 'tenant_id'])
            expect(payload).not.toContain(internal);
    });

    it('rejects wrong-channel and malformed memberships while preserving an independently valid tier', async () => {
        catalogFixture([
            model('wrong-owner', { sale: route(2), premium: route(2) }),
            model('unknown-channel', { sale: route(999) }),
            model('missing-name', { sale: { channel_id: 1 } }),
            model('invalid-shape', ['sale']),
            model('non-numeric-channel', { sale: { ...route(1), channel_id: '1' } }),
        ]);
        expect((await loadBrowserCatalog()).models).toEqual([{ slug: 'wrong-owner', pricesByTier: { premium: null } }]);
    });

    it.each([
        [],
        [group('sale', 1, { newapi_channel_ids: [] })],
        [group('sale', 1), group('premium', 1)],
        [group('sale', 1), group('premium', 2, { newapi_group: 'billing-sale' })],
        [group('sale', 1), group('premium', 2, { is_default: true })],
    ])('fails closed for an invalid active topology: %j', async (...groups) => {
        catalogFixture([], groups);
        await expect(loadBrowserCatalog()).rejects.toThrow('invalid channel-group topology');
    });

    it('treats a latest empty price as unpriced, preserves genuine zero prices, and supports per-image prices', async () => {
        catalogFixture([
            model('empty', { sale: route(1) }, [
                { ...price('sale', null, null), effective_from: new Date('2025-03-01') },
                price('sale', 10, 50),
            ]),
            model('free', { sale: route(1) }, [price('sale', 0, 0)]),
            model('image', { sale: route(1) }, [{ ...price('sale', null, null), per_image_cny: 0.12 }]),
        ]);
        expect((await loadBrowserCatalog()).models).toEqual([
            { slug: 'empty', pricesByTier: { sale: null } },
            {
                slug: 'free',
                pricesByTier: { sale: { input_cny_per_1m: 0, output_cny_per_1m: 0, per_image_cny: null } },
            },
            {
                slug: 'image',
                pricesByTier: { sale: { input_cny_per_1m: null, output_cny_per_1m: null, per_image_cny: 0.12 } },
            },
        ]);
    });

    it('fails closed for corrupt latest billing metadata instead of falling back to an old scalar price', async () => {
        catalogFixture([
            model('corrupt', { sale: route(1) }, [
                { ...price('sale'), billing_details: { mode: 'tiered_token' }, effective_from: new Date('2025-03-01') },
                price('sale', 10, 50),
            ]),
        ]);
        await expect(loadBrowserCatalog()).rejects.toThrow('Invalid tiered pricing details');
    });
});

describe('loadBrowserCatalog dedicated customer quotes', () => {
    const dedicatedRule = { tier_key: 'sale', newapi_billing_group: 'billing-sale', multiplier: 0.18 };

    beforeEach(() => {
        catalogFixture([
            model('shared', { sale: route(1), premium: route(2) }, [
                { ...price('sale', '0.8000', 4.8), billing_details: conditionalDetails },
                price('premium', 3, 15),
            ]),
        ]);
    });

    it('replaces the public multiplier for every conditional/cache rate without rounding away precision or zero', async () => {
        mockMultipliers.mockResolvedValue([dedicatedRule]);
        const customer = await loadBrowserCatalog('customer-a');
        expect(mockMultipliers).toHaveBeenCalledWith('customer-a');
        expect(mockGetOption).toHaveBeenCalledWith('GroupRatio');
        const quote = customer.models[0].pricesByTier.sale!;
        if (quote.billing_details?.mode !== 'tiered_token') throw new Error('Expected complete token tiers');
        expect(quote.input_cny_per_1m).toBe(0.9);
        expect(quote.output_cny_per_1m).toBe(5.4);
        expect(quote.billing_details!.tiers[0].rates).toEqual({
            input: 0.9,
            output: 5.4,
            cache_read: 0.000000432,
            cache_write: 0,
            cache_write_1h: 0.36,
        });
        expect(quote.billing_details!.tiers[1].rates.cache_read).toBe(0.000000864);
        expect(quote.billing_details!.tiers[0].max_input_tokens).toBe(272000);
        expect(quote.billing_details!.semantics).toBe('whole_request');
        expect(customer.models[0].pricesByTier.premium!.input_cny_per_1m).toBe(3);
        expect((await loadBrowserCatalog()).models[0].pricesByTier.sale!.input_cny_per_1m).toBe(0.8);
        expect(conditionalDetails.tiers[0].rates.cache_read).toBe(0.000000384);
    });

    it('keeps a dedicated zero price and scales scalar Decimal and per-image prices', async () => {
        catalogFixture([
            model('scalar', { sale: route(1) }, [price('sale', '0.0128', 0.064)]),
            model('image', { sale: route(1) }, [{ ...price('sale', null, null), per_image_cny: 0.12 }]),
        ]);
        mockMultipliers.mockResolvedValue([dedicatedRule]);
        const scaled = await loadBrowserCatalog('customer-a');
        expect(scaled.models[0].pricesByTier.sale!.input_cny_per_1m).toBe(0.0144);
        expect(scaled.models[1].pricesByTier.sale!.per_image_cny).toBe(0.135);
        mockMultipliers.mockResolvedValue([{ ...dedicatedRule, multiplier: 0 }]);
        const free = await loadBrowserCatalog('customer-a');
        expect(free.models[0].pricesByTier.sale!.input_cny_per_1m).toBe(0);
        expect(free.models[1].pricesByTier.sale!.per_image_cny).toBe(0);
    });

    it('does not call new-api for customers without current overrides and never revives retired override tiers', async () => {
        await loadBrowserCatalog('customer-a');
        mockMultipliers.mockResolvedValue([
            { tier_key: 'retired', newapi_billing_group: 'billing-retired', multiplier: 0.01 },
        ]);
        const catalog = await loadBrowserCatalog('customer-b');
        expect(mockGetOption).not.toHaveBeenCalled();
        expect(catalog.tiers.map((tier) => tier.key)).toEqual(['sale', 'premium']);
        expect(catalog.models[0].pricesByTier.sale!.input_cny_per_1m).toBe(0.8);
    });

    it.each([null, '{}', '[]', 'invalid', '{"billing-sale":0}', '{"billing-sale":-1}', '{"billing-sale":"0.16"}'])(
        'fails closed when the public denominator is unverifiable: %s',
        async (raw) => {
            mockMultipliers.mockResolvedValue([dedicatedRule]);
            mockGetOption.mockResolvedValue(raw);
            await expect(loadBrowserCatalog('customer-a')).rejects.toThrow();
        },
    );

    it.each([
        [dedicatedRule, dedicatedRule],
        [{ ...dedicatedRule, tier_key: 'premium' }],
        [{ ...dedicatedRule, newapi_billing_group: 'retired' }],
        [{ ...dedicatedRule, tier_key: 'retired' }],
        [{ ...dedicatedRule, multiplier: -1 }],
    ])('fails closed for ambiguous or misaligned customer overrides: %j', async (...overrides) => {
        mockMultipliers.mockResolvedValue(overrides);
        await expect(loadBrowserCatalog('customer-a')).rejects.toThrow('Cannot verify dedicated customer price');
    });

    it('propagates customer lookup and multiplier verification failures rather than returning public prices', async () => {
        mockMultipliers.mockRejectedValueOnce(new Error('customer lookup unavailable'));
        await expect(loadBrowserCatalog('customer-a')).rejects.toThrow('customer lookup unavailable');
        mockMultipliers.mockResolvedValue([dedicatedRule]);
        mockGetOption.mockRejectedValue(new Error('upstream unavailable'));
        await expect(loadBrowserCatalog('customer-a')).rejects.toThrow('upstream unavailable');
    });
});

describe('loadBrowserCatalog Seedance price provenance', () => {
    function seedanceFixture(slug?: string) {
        const fixture = videoRuleFixture();
        const modelSlug = slug ?? fixture.slug;
        catalogFixture([model(modelSlug, { sale: route(1) }, [fixture.videoCatalogPrice])]);
        mockCostRules.mockResolvedValue([{ ...fixture.row, model: { slug: modelSlug } }]);
        mockGetOption.mockResolvedValue(JSON.stringify({ 'billing-sale': 0.16 }));
        return { ...fixture, slug: modelSlug };
    }

    it('displays the full official matrix separately from the 0.72 public price and 0.576 customer price', async () => {
        const slug = 'doubao-seedance-2-0-260128';
        const official = VIDEO_TOKEN_COMBOS.map((combo, i) => ({
            ...combo,
            price: [46, 28, 46, 28, 51, 31, 26, 16][i],
        }));
        const config = videoQuoteCostConfig({ official, buy_discount: 0.5, sell_discount: 0.72 });
        const liveGroup = 1 / BASE_FX;
        const cells = official.map(({ price, ...combo }) => ({ ...combo, price: Math.round(price * 72) / 100 }));
        const details = { version: 1, mode: 'video_token', unit: 'cny_per_million_tokens', cells };
        catalogFixture([model(slug, { sale: route(1) }, [{ ...price('sale', null, null), billing_details: details }])]);
        mockCostRules.mockResolvedValue([{ tier: 'sale', ...route(1), config, model: { slug } }]);
        mockGetOption.mockResolvedValue(JSON.stringify({ 'billing-sale': liveGroup }));
        mockGetPricingPublishOptions.mockResolvedValue({ GroupRatio: JSON.stringify({ 'billing-sale': liveGroup }) });
        mockMultipliers.mockResolvedValue([
            { tier_key: 'sale', newapi_billing_group: 'billing-sale', multiplier: liveGroup * 0.8 },
        ]);
        const catalog = await loadBrowserCatalog('customer-a', { includePriceBreakdown: true });
        expect(catalog.models[0].breakdownByTier?.sale).toMatchObject({
            dynamic: true,
            groupMultiplier: 0.72,
            base: { billing_details: { cells: official } },
        });
        expect(catalog.models[0].pricesByTier.sale).toMatchObject({
            customer_pricing: { basis: 'public', multiplier: 0.8, official_multiplier: 0.576 },
            billing_details: {
                cells: expect.arrayContaining([
                    { resolution: '720p', video_input: 'none', price: 26.496 },
                    { resolution: '720p', video_input: 'video', price: 16.128 },
                ]),
            },
        });
    });

    it('shows the configured 75折 marker only when the full live quote matches', async () => {
        seedanceFixture();
        const catalog = await loadBrowserCatalog();
        const pricing = catalog.models[0].pricesByTier.sale!;
        expect(pricing.price_provenance).toMatchObject({
            source: 'pricing_cost_rule',
            discount: 0.75,
            verifiable: true,
        });
        expect(pricing.billing_details?.mode).toBe('video_token');
    });

    it('shows the configured 75折 marker for the production Seedance model slug', async () => {
        seedanceFixture('doubao-seedance-2-0-260128');
        const pricing = (await loadBrowserCatalog()).models[0].pricesByTier.sale!;
        expect(pricing.price_provenance).toMatchObject({
            source: 'pricing_cost_rule',
            discount: 0.75,
            verifiable: true,
        });
    });

    it('shows only supported Mini resolutions while preserving stored metadata and other model rules', async () => {
        const fixture = videoRuleFixture();
        const miniSlug = 'seedance-2-0-mini';
        const seedance25Slug = 'doubao-seedance-2-5-260628';
        const miniPrice = {
            ...fixture.videoCatalogPrice,
            billing_details: {
                ...fixture.videoCatalogPrice.billing_details,
                cells: fixture.videoCatalogPrice.billing_details.cells.map((cell) => ({ ...cell })),
            },
        };
        const seedance25Price = {
            ...fixture.videoCatalogPrice,
            billing_details: {
                ...fixture.videoCatalogPrice.billing_details,
                cells: fixture.videoCatalogPrice.billing_details.cells.map((cell) => ({ ...cell })),
            },
        };
        catalogFixture([
            model(fixture.slug, { sale: route(1) }, [fixture.videoCatalogPrice]),
            model(miniSlug, { sale: route(1) }, [miniPrice]),
            model(seedance25Slug, { sale: route(1) }, [seedance25Price]),
        ]);

        const catalog = await loadBrowserCatalog();
        const seedance20 = catalog.models.find((entry) => entry.slug === fixture.slug)!.pricesByTier.sale!;
        const mini = catalog.models.find((entry) => entry.slug === miniSlug)!.pricesByTier.sale!;
        const seedance25 = catalog.models.find((entry) => entry.slug === seedance25Slug)!.pricesByTier.sale!;
        const cells20 = seedance20.billing_details?.mode === 'video_token' ? seedance20.billing_details.cells : [];
        const cellsMini = mini.billing_details?.mode === 'video_token' ? mini.billing_details.cells : [];
        const cells25 = seedance25.billing_details?.mode === 'video_token' ? seedance25.billing_details.cells : [];

        expect(cells20).toHaveLength(8);
        expect(cells20.some((cell) => cell.resolution === '4k')).toBe(true);
        expect(cellsMini).toHaveLength(4);
        expect(cellsMini.every((cell) => cell.resolution === '480p' || cell.resolution === '720p')).toBe(true);
        expect(cells25).toHaveLength(6);
        expect(cells25.some((cell) => cell.resolution === '4k')).toBe(false);
        expect(miniPrice.billing_details.cells).toHaveLength(8);
        expect(seedance25Price.billing_details.cells).toHaveLength(8);
    });

    it('scales customer prices once while retaining the standard sale discount provenance', async () => {
        seedanceFixture();
        mockMultipliers.mockResolvedValue([
            { tier_key: 'sale', newapi_billing_group: 'billing-sale', multiplier: 0.08 },
        ]);
        const catalog = await loadBrowserCatalog('customer-a');
        const pricing = catalog.models[0].pricesByTier.sale!;
        expect(pricing.price_provenance).toMatchObject({ discount: 0.75, verifiable: true });
        const cells = pricing.billing_details?.mode === 'video_token' ? pricing.billing_details.cells : [];
        expect(cells[0].price).toBeCloseTo(videoRuleFixture().quote[0].actual * 0.5);
    });

    it.each([
        ['missing cost rule', () => mockCostRules.mockResolvedValue([])],
        ['stale mapping', () => mockCostRules.mockResolvedValue([{ ...videoRuleFixture().row, channel_id: 2 }])],
        ['wrong GroupRatio', () => mockGetOption.mockResolvedValue(JSON.stringify({ 'billing-sale': 0.2 }))],
        [
            'catalog price drift',
            () => {
                const fixture = videoRuleFixture();
                const cells = [...fixture.videoCatalogPrice.billing_details.cells];
                cells[0] = { ...cells[0], price: cells[0].price + 0.01 };
                catalogFixture([
                    model(fixture.slug, { sale: route(1) }, [
                        {
                            ...fixture.videoCatalogPrice,
                            billing_details: { ...fixture.videoCatalogPrice.billing_details, cells },
                        },
                    ]),
                ]);
                mockCostRules.mockResolvedValue([fixture.row]);
            },
        ],
    ])('hides the marker for %s', async (_label, mutate) => {
        seedanceFixture();
        mutate();
        const pricing = (await loadBrowserCatalog()).models[0].pricesByTier.sale!;
        expect(pricing).not.toHaveProperty('price_provenance');
    });

    it('hides the marker for scheduled discounts', async () => {
        const fixture = seedanceFixture();
        catalogFixture([
            model(fixture.slug, { sale: route(1) }, [
                {
                    ...fixture.videoCatalogPrice,
                    billing_details: {
                        ...fixture.videoCatalogPrice.billing_details,
                        scheduled_discount: {
                            start: '00:00',
                            end: '08:00',
                            timezone: 'Asia/Shanghai',
                            multiplier: 0.75,
                        },
                    },
                },
            ]),
        ]);
        expect((await loadBrowserCatalog()).models[0].pricesByTier.sale!).not.toHaveProperty('price_provenance');
    });
});

it('groups the SD special SKUs under one model and uses the group’s exact prices', async () => {
    const sdPrice = (amount: number) => ({
        ...price('sd', null, null),
        billing_details: {
            version: 1,
            mode: 'media',
            unit: 'cny_per_second',
            default_price: amount,
            resolution_prices: {},
        },
    });
    catalogFixture(
        [
            {
                ...model('sd-2-mini-480', { sd: route(21) }, [sdPrice(0.1)]),
                upstream_description: '上游480视频版',
                description_override: '自定义480视频版',
            },
            {
                ...model('sd-2-mini-480-novideo', { sd: route(21) }, [sdPrice(0.125)]),
                upstream_description: '上游480无视频版',
            },
            { ...model('sd-2-mini-720', { sd: route(21) }, [sdPrice(0.15)]), upstream_description: '上游720视频版' },
            {
                ...model('sd-2-mini-720-novideo', { sd: route(21) }, [sdPrice(0.125)]),
                upstream_description: '上游720无视频版',
            },
            model('sd-2.5-720P-限时特价', { sd: route(21) }, [sdPrice(0.87)]),
            model('sd-2.0-官方版-720p', { sd: route(21) }, [sdPrice(1.02)]),
            model('seedance2.0-pro-720p', { sale: route(1) }),
        ],
        [group('sale', 1), group('sd', 21, { newapi_group: 'SD特惠', billing_unit: 'second' })],
    );
    const catalog = await loadBrowserCatalog(undefined, { useNewApiGroupNames: true });
    expect(catalog.models.map((item) => item.slug)).toEqual(['seedance2.0-pro-720p', 'sd-2-mini']);
    expect(catalog.models[1].pricesByTier).toMatchObject({
        sd: {
            billing_details: {
                resolution_prices: { '480p': 0.125, '720p': 0.125 },
                reference_video_prices: { '480p': 0.1, '720p': 0.15 },
            },
        },
    });
    expect(catalog.models[1].description).toBe(
        '480p 无参考视频：上游480无视频版\n' +
            '480p 含参考视频：自定义480视频版\n' +
            '720p 无参考视频：上游720无视频版\n' +
            '720p 含参考视频：上游720视频版',
    );
    expect(catalog.tiers.find((tier) => tier.key === 'sd')?.label).toBe('SD特惠');
});

it('only folds priced SD special conditions into the partner model and hides an empty SD tier', async () => {
    const unit = (amount: number) => ({
        version: 1 as const,
        mode: 'media' as const,
        unit: 'cny_per_second' as const,
        default_price: amount,
        resolution_prices: {},
    });
    catalogFixture(
        [
            model('sd-2-mini-480', { sd: route(21) }, [{ ...price('sd'), billing_details: unit(0.1) }]),
            model('sd-2-mini-480-novideo', { sd: route(21) }, [{ ...price('sd'), billing_details: unit(0.125) }]),
            model('sd-2.5-720P-限时特价', { sd: route(21) }, [{ ...price('sd'), billing_details: unit(0.87) }]),
        ],
        [group('sale', 1), group('sd', 21, { newapi_group: 'SD特惠', billing_unit: 'second' })],
    );
    const quote = {
        input_cny_per_1m: null,
        output_cny_per_1m: null,
        per_image_cny: null,
        billing_details: unit(0.5),
    };
    const inactiveQuote: [string, string, TierPricing] = ['sd-2.5-720P-限时特价', 'sd', quote];
    expect(await loadBrowserCatalog(undefined, { partner: partnerDisplay(['sd'], [inactiveQuote]) })).toEqual({
        models: [],
        tiers: [],
    });
    const partner = partnerDisplay(['sd'], [inactiveQuote, ['sd-2-mini-480-novideo', 'sd', quote]]);
    const catalog = await loadBrowserCatalog(undefined, { partner });
    expect(catalog.tiers.map((tier) => tier.key)).toEqual(['sd']);
    expect(catalog.models.map((entry) => entry.slug)).toEqual(['sd-2-mini']);
    expect(catalog.models[0].multipliersByTier).toEqual({});
    expect(catalog.models[0].pricesByTier.sd?.billing_details).toMatchObject({
        resolution_prices: { '480p': 0.5 },
        reference_video_prices: {},
    });
});
it('shows only matched, active call-video prices in the dedicated platform group', async () => {
    const sku = 'sd-2.5-480-fixed';
    const membership = { sale: { channel_id: 1, upstream_model: sku } };
    const details = { version: 1, mode: 'media', unit: 'cny_per_request', default_price: 2.4, resolution_prices: {} };
    const callPrice = { ...price('sale', null, null), billing_details: details };
    const owner = group('sale', 1, { newapi_group: 'SD特惠-按次', billing_unit: 'call' });
    const item = model(sku, membership, [callPrice]);
    mockCallRetail.mockResolvedValue([{ sku, ready: true, price: 2.4, channel_id: 1 }]);
    catalogFixture([item], [owner]);
    expect((await loadBrowserCatalog()).models).toMatchObject([
        { slug: sku, pricesByTier: { sale: { billing_details: details } } },
    ]);
    expect((await loadBrowserCatalog('user', { partner: partnerDisplay(['sale']) })).models).toEqual([]);
    for (const row of [
        { ...item, archived: true },
        model(sku, membership, []),
        model(sku, { sale: route(1) }, [callPrice]),
        model(sku, membership, [{ ...callPrice, billing_details: { ...details, default_price: 1 } }]),
        model(sku, membership, [{ ...callPrice, billing_details: { ...details, unit: 'cny_per_second' } }]),
    ]) {
        catalogFixture([row], [owner]);
        expect((await loadBrowserCatalog()).models).toEqual([]);
    }
    for (const invalid of [{ billing_unit: 'second' }, { newapi_group: 'SD特惠' }]) {
        catalogFixture([item], [{ ...owner, ...invalid }]);
        expect((await loadBrowserCatalog()).models).toEqual([]);
    }
});
