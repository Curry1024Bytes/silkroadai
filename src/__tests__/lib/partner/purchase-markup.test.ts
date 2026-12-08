import { describe, expect, it } from 'vitest';
import type { PartnerAdminPriceAmount } from '@/lib/partner/admin-price-comparison';
import type { PartnerModelPricingRow, PartnerPriceCell } from '@/lib/partner/model-pricing-types';
import { purchaseMarkupRatio, quotePurchaseMarkup } from '@/lib/partner/purchase-markup';

function amount(key: string, amount: number, unit: PartnerAdminPriceAmount['unit'] = 'million_tokens') {
    return { key, label: key, unit, amount };
}

function cell(condition: string, base_cny: number | null = null): PartnerPriceCell {
    return {
        condition,
        label: condition,
        base_cny,
        wholesale_ratio: null,
        retail_ratio: null,
        owner_ratio: null,
        effective_wholesale_ratio: null,
        effective_retail_ratio: null,
        effective_owner_ratio: null,
    };
}

const textModel: PartnerModelPricingRow = {
    group_key: 'text',
    group_name: 'Text group',
    billing_group: 'billing-text',
    model: 'text-model',
    display_name: 'Text model',
    basis: 'native',
    reference_source: null,
    base_prices: [amount('0:input', 3), amount('0:output', 8), amount('0:cache_read', 2), amount('1:input', 6)],
    cells: [cell('')],
};

const officialVideo: PartnerModelPricingRow = {
    ...textModel,
    group_key: 'video',
    model: 'video-model',
    basis: 'official_video_token',
    base_prices: [],
    cells: [cell(''), cell('480p·none', 46), cell('480p·video', 28), cell('720p·none', 46)],
};

describe('purchase markup', () => {
    it('uses the cost-heavy tier or component and rounds the ratio up at the stored precision', () => {
        const purchases = [
            amount('input', 1),
            amount('0:output', 2),
            amount('cache_read', 0.4),
            amount('1:input', 2.5),
        ];
        expect(purchaseMarkupRatio(textModel, '', purchases, 15)).toBe(0.479167);
    });

    it('rejects missing components and unit mismatches instead of treating them as free', () => {
        const purchases = [amount('input', 1), amount('output', 2), amount('cache_read', 0.4, 'second')];
        expect(purchaseMarkupRatio(textModel, '', purchases, 20)).toBeNull();
    });

    it('uses the most expensive recorded image variant for a fixed charge per call', () => {
        const perCall = { ...textModel, base_prices: [amount('call', 2, 'call')] };
        const purchases = [amount('portrait', 0.8, 'call'), amount('landscape', 0.5, 'call')];
        expect(purchaseMarkupRatio(perCall, '', purchases, 20)).toBe(0.48);
    });

    it('matches official video token costs against the exact condition', () => {
        const costs = [amount('480p·none', 27.6), amount('480p·video', 16.8)];
        expect(purchaseMarkupRatio(officialVideo, '480p·none', costs, 20)).toBe(0.72);
        expect(purchaseMarkupRatio(officialVideo, '480p·video', costs, 20)).toBe(0.72);
        expect(purchaseMarkupRatio(officialVideo, '720p·none', costs, 20)).toBeNull();
        expect(purchaseMarkupRatio(officialVideo, '', costs, 20)).toBeNull();
    });

    it('uses only exact recorded image-resolution purchase costs for a per-image markup', () => {
        const image: PartnerModelPricingRow = {
            ...textModel,
            basis: 'image_resolution',
            base_prices: [],
            cells: [cell(''), cell('1k', 0.04), cell('2k', 0.05), cell('4k', 0.06)],
        };
        const costs = [amount('1k', 0.025, 'image'), amount('2k', 0.03, 'image')];
        expect(purchaseMarkupRatio(image, '1k', costs, 20)).toBe(0.75);
        expect(purchaseMarkupRatio(image, '2k', costs, 20)).toBe(0.72);
        expect(purchaseMarkupRatio(image, '4k', costs, 20)).toBeNull();
        expect(purchaseMarkupRatio(image, '', costs, 20)).toBeNull();
    });

    it('prices exact seconds against the fixed private billing base', () => {
        const perSecond: PartnerModelPricingRow = {
            ...textModel,
            basis: 'fixed_video_second',
            base_prices: [amount('second', 3, 'second')],
        };
        expect(purchaseMarkupRatio(perSecond, '', [amount('second', 0.185, 'second')], 20)).toBe(0.074);
        expect(purchaseMarkupRatio(perSecond, '', [amount('second', 0.185)], 20)).toBeNull();
    });

    it('matches procurement by group and model and emits unavailable concrete conditions', () => {
        const comparison = {
            group_key: officialVideo.group_key,
            model: officialVideo.model,
            cells: [{ condition: '480p·none', purchase_prices: [amount('480p·none', 23)], platform_prices: [] }],
        };
        expect(quotePurchaseMarkup([officialVideo], [{ ...comparison, group_key: 'other' }, comparison], 20)).toEqual([
            { group_key: 'video', model: 'video-model', condition: '480p·none', ratio: 0.6 },
            { group_key: 'video', model: 'video-model', condition: '480p·video', ratio: null },
            { group_key: 'video', model: 'video-model', condition: '720p·none', ratio: null },
        ]);
    });

    it('handles explicit zero-cost components and rejects unbillable or out-of-range quotes', () => {
        const perCall = { ...textModel, base_prices: [amount('call', 0.01, 'call')] };
        expect(purchaseMarkupRatio(perCall, '', [amount('call', 1, 'call')], 0.01)).toBeNull();
        expect(purchaseMarkupRatio(perCall, '', [amount('call', 0, 'call')], 20)).toBeNull();
        expect(purchaseMarkupRatio(perCall, '', [amount('call', 0.005, 'call')], 0)).toBe(0.5);
        expect(purchaseMarkupRatio(perCall, '', [amount('call', 0.005, 'call')], Infinity)).toBeNull();
    });
});
