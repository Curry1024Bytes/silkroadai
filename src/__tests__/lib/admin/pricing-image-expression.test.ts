import { describe, expect, it, vi } from 'vitest';
import {
    buildImageResolutionExpression,
    normalizeImageResolution,
    parseImageResolutionExpression,
} from '@/lib/admin/pricing-image-expression';

vi.mock('@/lib/newapi/quota-units', async (load) => ({
    ...(await load<typeof import('@/lib/newapi/quota-units')>()),
    QUOTA_PER_USD: 500_000,
    USD_TO_CNY_RATE: 1,
}));

import { readSyncPrice, syncPricesFromOptions } from '@/lib/newapi/catalog-sync-prices';
import {
    customerPrice,
    planModelWrites,
    readBasePrice,
    type ImageResolutionBasePrice,
} from '@/lib/admin/pricing-simple-core';

const base: ImageResolutionBasePrice = {
    mode: 'image_resolution',
    cells: [
        { resolution: '1K', price: 0.04 },
        { resolution: '2K', price: 0.05 },
        { resolution: '4K', price: 0.06 },
    ],
    fallbackResolution: '4K',
};

const model = 'gpt-image-2.6';
const expr = 'billing_setting.billing_expr';
const mode = 'billing_setting.billing_mode';

describe('image specification pricing', () => {
    it('round-trips a native per-image expression including externally changed coefficients', () => {
        const expression = buildImageResolutionExpression(base.cells);
        expect(parseImageResolutionExpression(expression)).toEqual({ cells: base.cells, fallbackResolution: '4K' });
        expect(parseImageResolutionExpression(expression.replace('fixed(0.04)', 'fixed(0.0350)')).cells[0].price).toBe(
            0.035,
        );
        expect(expression).toContain('* image_count');
    });

    it('requires explicit supported sizes and rejects altered tariff shapes', () => {
        expect(normalizeImageResolution('2048x2048')).toBe('2K');
        expect(normalizeImageResolution('4k')).toBe('4K');
        expect(normalizeImageResolution('auto')).toBeNull();
        expect(normalizeImageResolution(' 1K ')).toBeNull();
        const expression = buildImageResolutionExpression(base.cells);
        expect(() => parseImageResolutionExpression(expression.replace('"1K"', '"1 K"'))).toThrow();
        expect(() => parseImageResolutionExpression(expression.replace('* image_count', '* 2'))).toThrow();
        expect(() => buildImageResolutionExpression(base.cells.slice(0, 2))).toThrow();
    });

    it('writes genuine native price options for a newly discovered unpriced model and reads them back', () => {
        const options: Record<string, unknown> = {
            ModelRatio: { 'another-model': 1 },
            CompletionRatio: {},
            ModelPrice: {},
            GroupRatio: { images: 2 },
            [expr]: {},
            [mode]: {},
        };
        for (const write of planModelWrites(options, model, base)) options[write.key] = write.value;
        expect(options.ModelRatio).toEqual({ 'another-model': 1 });
        expect(readBasePrice(options, model)).toEqual(base);
        const readback = readSyncPrice(syncPricesFromOptions(options), model, 'images');
        expect(readback.basis).toBe('request');
        expect(readback.reason).toBeNull();
        expect(readback.price).toEqual(customerPrice(base, 2));
    });

    it('permits explicit conversion of the existing component-token image tariff', () => {
        const options = {
            ModelRatio: {},
            CompletionRatio: {},
            ModelPrice: {},
            GroupRatio: { images: 1 },
            [expr]: { [model]: 'tier("standard", p * 5 + cr * 1.25 + img * 8 + img_cr * 2 + c * 30)' },
            [mode]: { [model]: 'tiered_expr' },
        };
        expect(planModelWrites(options, model, base)).toEqual([
            expect.objectContaining({ key: expr, target: buildImageResolutionExpression(base.cells) }),
        ]);
    });
});
