import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminPrincipal } from '@/lib/admin/auth';
import { BASE_FX, RATIO_UNIT } from '@/lib/admin/pricing-simple-core';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import type { PartnerModelPricingRow } from '@/lib/partner/model-pricing-types';

const mocks = vi.hoisted(() => ({
    groups: vi.fn(),
    costs: vi.fn(),
    fixed: vi.fn(),
    options: vi.fn(),
    sdPrices: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        channelGroup: { findMany: mocks.groups },
        pricingCostRule: { findMany: mocks.costs },
        platformMediaPricingRule: { findMany: mocks.fixed },
    },
}));
vi.mock('@/lib/newapi/client', () => ({ getPricingPublishOptions: mocks.options }));
vi.mock('@/lib/admin/sd-special-pricing', () => ({ loadSdSpecialPrices: mocks.sdPrices }));

import { loadPartnerAdminPriceComparison } from '@/lib/partner/admin-price-comparison';

const admin: AdminPrincipal = { user: null, viaBreakGlass: true, role: 'superadmin', tenant_id: null };
const tier = {
    key: 'text',
    display_name: '文本',
    tenant_id: PLATFORM_TENANT_ID,
    enabled: true,
    newapi_group: 'text-native',
    newapi_channel_ids: [4],
    is_default: true,
    purchase_rate: '0.10',
};
const model: PartnerModelPricingRow = {
    group_key: tier.key,
    group_name: tier.display_name,
    billing_group: tier.newapi_group,
    model: 'text-model',
    display_name: 'Text Model',
    basis: 'native',
    reference_source: null,
    supports_group_default: true,
    base_prices: [{ key: '0:input', label: '输入', unit: 'million_tokens', amount: 8 * BASE_FX }],
    cells: [
        {
            condition: '',
            label: '整模型',
            base_cny: null,
            wholesale_ratio: null,
            retail_ratio: null,
            owner_ratio: null,
            effective_wholesale_ratio: null,
            effective_retail_ratio: null,
            effective_owner_ratio: null,
        },
    ],
};

const sdTier = { ...tier, key: 'sd', display_name: '按秒计费', newapi_group: 'SD特惠' };
const sdModel: PartnerModelPricingRow = {
    ...model,
    group_key: sdTier.key,
    group_name: sdTier.display_name,
    billing_group: sdTier.newapi_group,
    model: 'sd-2-mini-480',
    basis: 'fixed_video_second',
    base_prices: [{ key: 'second', label: '', unit: 'second', amount: BASE_FX }],
};
const pluginSecondTier = {
    ...tier,
    key: 'vendor-video',
    display_name: '供应商视频',
    newapi_group: 'video-native',
    newapi_channel_ids: [42],
    purchase_rate: '0.25',
};
const pluginSecondModel: PartnerModelPricingRow = {
    ...sdModel,
    group_key: pluginSecondTier.key,
    group_name: pluginSecondTier.display_name,
    billing_group: pluginSecondTier.newapi_group,
    model: 'provider-video-model',
    display_name: 'Provider video',
    fixed_second_platform_base_cny: 0.4,
};

beforeEach(() => {
    vi.resetAllMocks();
    mocks.groups.mockResolvedValue([tier]);
    mocks.costs.mockResolvedValue([]);
    mocks.fixed.mockResolvedValue([]);
    mocks.options.mockResolvedValue({
        GroupRatio: { 'text-native': 0.15 },
        ModelPrice: {},
        ModelRatio: { 'text-model': 8 / RATIO_UNIT },
        CompletionRatio: { 'text-model': 5 },
    });
});

describe('partner admin price comparison', () => {
    it('uses the audio channel tariff even when an obsolete global call price exists', async () => {
        const audio = {
            ...model,
            model: 'seed-audio-1.5',
            base_prices: [{ key: 'call', label: '每次', unit: 'call' as const, amount: 2 }],
        };
        mocks.options.mockResolvedValue({
            GroupRatio: { 'text-native': 1.2 },
            ModelPrice: { [audio.model]: 17 },
            'billing_setting.plugin_billing_expr': { [`aigas-audio::${audio.model}`]: 'tier("base", u("calls") * 2)' },
        });
        const result = await loadPartnerAdminPriceComparison(admin, [audio]);
        expect(result.model_comparisons[0].cells[0].platform_prices).toMatchObject([
            { unit: 'call', amount: 2.4 * BASE_FX },
        ]);
    });

    it('shows the saved tier purchase rate and live platform rate, including groups with no editable models', async () => {
        mocks.groups.mockResolvedValue([
            tier,
            { ...tier, key: 'empty', display_name: '未开放代理', newapi_group: 'empty', purchase_rate: null },
        ]);
        const { group_comparisons, model_comparisons } = await loadPartnerAdminPriceComparison(admin, [model]);
        expect(group_comparisons).toEqual([
            {
                group_key: 'text',
                group_name: '文本',
                billing_group: 'text-native',
                purchase_ratio: 0.1,
                platform_ratio: 0.15,
            },
            {
                group_key: 'empty',
                group_name: '未开放代理',
                billing_group: 'empty',
                purchase_ratio: null,
                platform_ratio: null,
            },
        ]);
        expect(model_comparisons[0].cells[0].purchase_prices[0].amount).toBeCloseTo(0.8 * BASE_FX);
        expect(model_comparisons[0].cells[0].platform_prices[0].amount).toBeCloseTo(1.2 * BASE_FX);
    });

    it('uses a mapped model procurement quote and ignores an obsolete channel quote', async () => {
        const quote = {
            tier: tier.key,
            channel_id: 4,
            upstream_model: model.model,
            model: {
                slug: model.model,
                tenant_id: PLATFORM_TENANT_ID,
                enabled: true,
                upstream_map: { text: { channel_id: 4, upstream_model: model.model } },
            },
            config: {
                version: 1,
                basis: 'token',
                currency: 'cny',
                credits_per_cny: 1,
                upstream_multiplier: 0.3,
                markup_percent: 10,
                source_note: '',
                token_rates: { input: 8, output: 40, cache_read: null, cache_write: null },
                variants: [],
            },
        };
        mocks.costs.mockResolvedValueOnce([quote]).mockResolvedValueOnce([{ ...quote, channel_id: 99 }]);
        const current = await loadPartnerAdminPriceComparison(admin, [model]);
        expect(current.model_comparisons[0].cells[0].purchase_prices[0].amount).toBe(2.4);
        const obsolete = await loadPartnerAdminPriceComparison(admin, [model]);
        expect(obsolete.model_comparisons[0].cells[0].purchase_prices[0].amount).toBeCloseTo(0.8 * BASE_FX);
    });

    it('uses verified per-second procurement costs for generic plugin models and falls back only to a saved group rate', async () => {
        mocks.groups.mockResolvedValue([pluginSecondTier]);
        mocks.options.mockResolvedValue({ GroupRatio: { 'video-native': 2 } });
        const quote = {
            tier: pluginSecondTier.key,
            channel_id: 42,
            upstream_model: pluginSecondModel.model,
            model: {
                slug: pluginSecondModel.model,
                tenant_id: PLATFORM_TENANT_ID,
                enabled: true,
                upstream_map: {
                    [pluginSecondTier.key]: { channel_id: 42, upstream_model: pluginSecondModel.model },
                },
            },
            config: {
                version: 1,
                basis: 'video',
                video_unit: 'second',
                currency: 'cny',
                credits_per_cny: 1,
                upstream_multiplier: 0.5,
                markup_percent: 0,
                source_note: '',
                token_rates: {
                    input: null,
                    output: null,
                    cache_read: null,
                    cache_write: null,
                    cache_write_1h: null,
                    cache_write_12h: null,
                },
                variants: [
                    {
                        key: 'base',
                        label: '基础',
                        resolution: '720p',
                        audio: 'any',
                        reference_video: 'any',
                        price: 0.4,
                        minimum_units: 1,
                        step_units: 1,
                    },
                ],
            },
        };
        mocks.costs.mockResolvedValue([quote]);

        const recorded = await loadPartnerAdminPriceComparison(admin, [pluginSecondModel]);
        expect(recorded.model_comparisons[0].cells[0]).toMatchObject({
            purchase_markup_eligible: true,
            purchase_prices: [{ key: 'second', unit: 'second', amount: 0.2 }],
            platform_prices: [{ key: 'second', unit: 'second', amount: 0.8 }],
        });

        mocks.costs.mockResolvedValue([]);
        const groupRate = await loadPartnerAdminPriceComparison(admin, [pluginSecondModel]);
        expect(groupRate.model_comparisons[0].cells[0]).toMatchObject({
            purchase_markup_eligible: true,
            purchase_prices: [{ key: 'second', unit: 'second', amount: 0.1 }],
        });

        mocks.groups.mockResolvedValue([{ ...pluginSecondTier, purchase_rate: null }]);
        const unknown = await loadPartnerAdminPriceComparison(admin, [pluginSecondModel]);
        expect(unknown.model_comparisons[0].cells[0]).toMatchObject({
            purchase_markup_eligible: false,
            purchase_prices: [],
        });
    });

    it('shows verified active SD per-second ranges even without a partner edit row', async () => {
        mocks.groups.mockResolvedValue([{ ...tier, key: 'sd', display_name: '按秒计费', newapi_group: 'SD特惠' }]);
        mocks.sdPrices.mockResolvedValue([
            { sku: 'sd-2-mini-480', ready: true, purchase: 0.75, retail: 1.1 },
            { sku: 'sd-2-mini-720', ready: true, purchase: 0.9, retail: 1.4 },
            { sku: 'sd-2-mini-720-novideo', ready: false, purchase: 0.6, retail: 0.7 },
            { sku: 'inactive-sku', ready: true, purchase: 0.01, retail: 99 },
        ]);
        const result = await loadPartnerAdminPriceComparison(admin, []);
        expect(result.group_comparisons).toEqual([
            {
                group_key: 'sd',
                group_name: '按秒计费',
                billing_group: 'SD特惠',
                purchase_ratio: null,
                platform_ratio: null,
                purchase_second_range: [0.75, 0.9],
                platform_second_range: [1.1, 1.4],
            },
        ]);
        expect(result.model_comparisons).toEqual([]);
    });

    it('only queries SD procurement for relevant active seconds rows when strict mode is enabled', async () => {
        mocks.groups.mockResolvedValue([tier, sdTier]);
        mocks.sdPrices.mockRejectedValue(new Error('SD procurement unavailable'));
        const result = await loadPartnerAdminPriceComparison(admin, [model], { requirePurchasePrices: true });
        expect(result.model_comparisons[0].cells[0].purchase_prices[0].amount).toBeCloseTo(0.8 * BASE_FX);
        expect(mocks.sdPrices).not.toHaveBeenCalled();
    });

    it('distinguishes a failed purchase read from unpriced or unverified SD rows', async () => {
        mocks.groups.mockResolvedValue([sdTier]);
        const readError = new Error('SD procurement unavailable');
        mocks.sdPrices.mockRejectedValueOnce(readError).mockResolvedValueOnce([
            { sku: sdModel.model, ready: true, purchase: null, retail: 1.1 },
            { sku: 'sd-2-mini-720', ready: false, purchase: 0.9, retail: 1.4 },
            { sku: 'sd-2.5-720P', ready: true, purchase: 0.42, retail: 1.4 },
        ]);
        await expect(loadPartnerAdminPriceComparison(admin, [sdModel], { requirePurchasePrices: true })).rejects.toBe(
            readError,
        );
        const result = await loadPartnerAdminPriceComparison(
            admin,
            [sdModel, { ...sdModel, model: 'sd-2-mini-720' }, { ...sdModel, model: 'sd-2.5-720P' }],
            { requirePurchasePrices: true },
        );
        expect(result.model_comparisons.map((row) => row.cells[0].purchase_prices)).toEqual([
            [],
            [],
            [{ key: 'second', label: '', unit: 'second', amount: 0.42 }],
        ]);
        expect(mocks.costs).not.toHaveBeenCalled();
    });

    it('reports markup eligibility without hiding stored SD procurement in the admin comparison', async () => {
        mocks.groups.mockResolvedValue([tier, sdTier]);
        mocks.sdPrices.mockResolvedValue([
            { sku: sdModel.model, ready: true, purchase: 0.75, retail: 1.1 },
            { sku: 'sd-2-mini-720', ready: false, purchase: 0.9, retail: 1.4 },
            { sku: 'inactive-sku', ready: true, purchase: 0.42, retail: 1 },
        ]);
        const rows = [
            sdModel,
            { ...sdModel, model: 'sd-2-mini-720' },
            { ...sdModel, model: 'inactive-sku' },
            { ...sdModel, billing_group: 'other' },
            { ...sdModel, group_key: tier.key },
        ];
        const ordinary = await loadPartnerAdminPriceComparison(admin, rows);
        expect(ordinary.model_comparisons.map((row) => row.cells[0].purchase_markup_eligible)).toEqual([
            true,
            false,
            false,
            false,
            false,
        ]);
        expect(ordinary.model_comparisons[1].cells[0].purchase_prices).toEqual([
            { key: 'second', label: '', unit: 'second', amount: 0.9 },
        ]);

        const strict = await loadPartnerAdminPriceComparison(admin, rows, { requirePurchasePrices: true });
        expect(strict.model_comparisons.map((row) => row.cells[0].purchase_prices)).toEqual([
            [{ key: 'second', label: '', unit: 'second', amount: 0.75 }],
            [],
            [],
            [],
            [],
        ]);
    });

    it('continues to show text comparisons when SD procurement is unavailable in the admin view', async () => {
        mocks.groups.mockResolvedValue([tier, sdTier]);
        mocks.sdPrices.mockRejectedValue(new Error('SD procurement unavailable'));
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const result = await loadPartnerAdminPriceComparison(admin, [model, sdModel]);
            expect(result.model_comparisons[0].cells[0].purchase_prices[0].amount).toBeCloseTo(0.8 * BASE_FX);
            expect(result.model_comparisons[1].cells[0].purchase_prices).toEqual([]);
            expect(warning).toHaveBeenCalledWith('[partner-admin-price-comparison] SD price lookup failed', {
                name: 'Error',
            });
        } finally {
            warning.mockRestore();
        }
    });

    it('propagates a failed mapped procurement query in strict mode', async () => {
        const readError = new Error('Procurement query failed');
        mocks.costs.mockRejectedValue(readError);
        await expect(loadPartnerAdminPriceComparison(admin, [model], { requirePurchasePrices: true })).rejects.toBe(
            readError,
        );
    });

    it('does not query purchase data for a non-superadmin', async () => {
        const result = await loadPartnerAdminPriceComparison({ ...admin, role: 'admin' }, [model]);
        expect(result).toEqual({ group_comparisons: [], model_comparisons: [] });
        expect(mocks.groups).not.toHaveBeenCalled();
        expect(mocks.costs).not.toHaveBeenCalled();
    });
});
