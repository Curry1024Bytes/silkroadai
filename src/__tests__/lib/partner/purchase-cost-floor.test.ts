import { describe, expect, it } from 'vitest';
import type { PartnerAdminPriceAmount } from '@/lib/partner/admin-price-comparison';
import type { PartnerModelPricingRow, PartnerPriceCell } from '@/lib/partner/model-pricing-types';
import { purchaseCostFloorRatio, purchaseMarkupRatio, sellsBelowPurchaseCost } from '@/lib/partner/purchase-markup';

function amount(key: string, value: number): PartnerAdminPriceAmount {
    return { key, label: key, unit: 'million_tokens', amount: value };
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
    base_prices: [amount('0:input', 3), amount('0:output', 8)],
    cells: [cell('')],
};

const video: PartnerModelPricingRow = {
    ...textModel,
    group_key: 'video',
    model: 'video-model',
    basis: 'official_video_token',
    base_prices: [],
    cells: [cell(''), cell('480p·none', 46)],
};

describe('purchase cost floor', () => {
    const purchases = [amount('input', 1.5), amount('output', 2)];

    it('is the zero-markup ratio, driven by the most cost-heavy component', () => {
        expect(purchaseCostFloorRatio(textModel, '', purchases)).toBe(0.5);
        expect(purchaseCostFloorRatio(textModel, '', purchases)).toBe(purchaseMarkupRatio(textModel, '', purchases, 0));
    });

    it('flags only multipliers below the floor', () => {
        expect(sellsBelowPurchaseCost(textModel, '', purchases, 0.4)).toBe(true);
        expect(sellsBelowPurchaseCost(textModel, '', purchases, 0.5)).toBe(false);
        expect(sellsBelowPurchaseCost(textModel, '', purchases, 0.8)).toBe(false);
    });

    it('does not guess when the purchase cost is unknown or the multiplier is unset', () => {
        expect(purchaseCostFloorRatio(textModel, '', [])).toBeNull();
        expect(sellsBelowPurchaseCost(textModel, '', [], 0.1)).toBe(false);
        expect(sellsBelowPurchaseCost(textModel, '', purchases, null)).toBe(false);
        expect(sellsBelowPurchaseCost(textModel, '', purchases, 0)).toBe(false);
        expect(sellsBelowPurchaseCost(textModel, '', purchases, Number.NaN)).toBe(false);
    });

    it('checks official video tokens per condition', () => {
        const costs = [amount('480p·none', 27.6)];
        expect(purchaseCostFloorRatio(video, '480p·none', costs)).toBe(0.6);
        expect(sellsBelowPurchaseCost(video, '480p·none', costs, 0.59)).toBe(true);
        expect(sellsBelowPurchaseCost(video, '480p·none', costs, 0.6)).toBe(false);
        expect(sellsBelowPurchaseCost(video, '', costs, 0.01)).toBe(false);
    });
});
