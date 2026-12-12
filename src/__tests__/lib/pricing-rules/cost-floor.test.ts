import { describe, expect, it } from 'vitest';
import type { PricingCostConfig } from '@/lib/admin/pricing-cost-types';
import { Prisma } from '@prisma/client';
import { buildImageResolutionExpression } from '@/lib/admin/pricing-image-expression';
import { belowCostItems } from '@/lib/pricing-rules/plan';
import { costFloor, mediaCostFloor } from '@/lib/pricing-rules/cost-floor';
import { USD_TO_CNY_RATE, quotaToCny } from '@/lib/newapi/quota-units';

const CHAT_FX = quotaToCny(1_000_000);

const tokens = (input: number, output: number): PricingCostConfig => ({
    version: 1,
    basis: 'token',
    currency: 'cny',
    credits_per_cny: 1,
    upstream_multiplier: 1,
    markup_percent: 0,
    source_note: '',
    token_rates: { input, output, cache_read: null, cache_write: null },
    variants: [],
});

const image = (price: number): PricingCostConfig => ({
    version: 1,
    basis: 'image',
    currency: 'cny',
    credits_per_cny: 1,
    upstream_multiplier: 1,
    markup_percent: 0,
    source_note: '',
    token_rates: { input: null, output: null, cache_read: null, cache_write: null },
    variants: [
        {
            key: 'std',
            label: '标准',
            resolution: '1024x1024',
            audio: 'any',
            reference_video: 'any',
            price,
            minimum_units: 1,
            step_units: 1,
        },
    ],
});

describe('costFloor', () => {
    it('takes the strictest token line', () => {
        const options = { ModelRatio: '{"m":0.5}', CompletionRatio: '{"m":2}' };
        const result = costFloor(tokens(2, 8), 'm', options);
        expect(result.checked).toBe(true);
        // input: 2 / (FX*0.5); output: 8 / (FX*0.5*2). Output is stricter.
        expect(result.floor).toBeCloseTo(Math.max(2 / (CHAT_FX * 0.5), 8 / (CHAT_FX * 0.5 * 2)), 12);
    });

    it('checks single-variant per-image prices against ModelPrice', () => {
        const result = costFloor(image(0.3), 'img', { ModelPrice: '{"img":0.25}' });
        expect(result.floor).toBeCloseTo(0.3 / (0.25 * USD_TO_CNY_RATE), 12);
    });

    it('reports what it cannot check instead of guessing', () => {
        expect(costFloor(tokens(2, 8), 'm', {}).reason).toBe('缺少模型倍率');
        expect(costFloor(tokens(2, 8), 'm', { 'billing_setting.billing_mode': '{"m":"tiered_expr"}' }).checked).toBe(
            false,
        );
        expect(costFloor({ basis: 'token' }, 'm', { ModelRatio: '{"m":1}' }).reason).toBe('成本配置无效');
        expect(costFloor(image(0.3), 'img', {}).floor).toBeNull();
    });
});

describe('actual media cost floor', () => {
    const options = {
        'billing_setting.billing_mode': { img: 'tiered_expr' },
        'billing_setting.billing_expr': {
            img: buildImageResolutionExpression([
                { resolution: '1K', price: 1 },
                { resolution: '2K', price: 2 },
                { resolution: '4K', price: 4 },
            ]),
        },
    };
    const config = image(1);
    config.variants = [
        { ...config.variants[0], resolution: '1K', key: '1k', price: 10 },
        { ...config.variants[0], resolution: '2K', key: '2k', price: 4 },
    ];

    it('uses the fixed purchase price per condition and keeps other legacy conditions', () => {
        expect(
            mediaCostFloor([{ unit: 'image', condition: '1k', purchase: 1 }], config, 'img', 'image', options),
        ).toBeCloseTo(2 / USD_TO_CNY_RATE);
        expect(
            mediaCostFloor([{ unit: 'second', condition: '1k', purchase: 1 }], config, 'img', 'image', options),
        ).toBeCloseTo(10 / USD_TO_CNY_RATE);
    });

    it('recognizes fixed-second prices by expression for any task plugin', () => {
        const options = {
            'billing_setting.plugin_billing_expr': { 'vendor-x::m': 'tier("base", u("seconds") * 0.5)' },
        };
        expect(
            mediaCostFloor(
                [{ unit: 'second', condition: '', purchase: 2 }],
                undefined,
                'm',
                'video',
                options,
                'vendor-x',
            ),
        ).toBeCloseTo(4 / USD_TO_CNY_RATE);
        expect(
            mediaCostFloor(
                [{ unit: 'image', condition: '', purchase: 2 }],
                undefined,
                'm',
                'video',
                options,
                'vendor-x',
            ),
        ).toBeNull();
        expect(
            mediaCostFloor(
                [{ unit: 'second', condition: '', purchase: 2 }],
                undefined,
                'm',
                'video',
                options,
                'different-vendor',
            ),
        ).toBeNull();
    });

    it('ignores stale channel costs and never lets a stale fixed amount suppress current procurement', () => {
        const state = {
            groups: [{ tenant_id: null, tier_key: 'tier', newapi_group: 'group', unified_sale_ratio: null }],
            rules: [],
            catalog: [
                {
                    id: 'id',
                    tenant_id: null,
                    modality: 'image',
                    upstream_map: { tier: { channel_id: 2, upstream_model: 'img' } },
                },
            ],
            costRules: [
                {
                    model_id: 'id',
                    tier: 'tier',
                    channel_id: 2,
                    upstream_model: 'img',
                    config: config as unknown as Prisma.JsonValue,
                },
            ],
            mediaCosts: [
                {
                    model_id: 'id',
                    tier: 'tier',
                    channel_id: 1,
                    upstream_model: 'img',
                    condition: '1k',
                    unit: 'image',
                    purchase_fixed_cny: new Prisma.Decimal(1),
                    retail_fixed_cny: null,
                },
            ],
            multipliers: [],
        };
        const params = {
            state,
            owned: { group: [] },
            nextGroupRatio: { group: 0.1 },
            nextRows: {},
            served: { group: ['img'] },
            options,
            channels: [],
        };
        expect(belowCostItems(params)[0].floor).toBeCloseTo(10 / USD_TO_CNY_RATE);
        state.mediaCosts[0].channel_id = 2;
        expect(belowCostItems(params)[0].floor).toBeCloseTo(2 / USD_TO_CNY_RATE);
        state.costRules[0].channel_id = 1;
        expect(belowCostItems(params)[0].floor).toBeCloseTo(1 / USD_TO_CNY_RATE);
    });
});
