import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PlazaReference } from '@/app/models/plaza-reference';
import type { TieredPricingDetails } from '@/lib/admin/pricing-publish-types';
import type { Reference } from '@/lib/price-library/specs';

const reference: Reference = {
    currency: 'USD',
    rates: { 'token::input': 4 },
    sources: { 'token::input': 'both' },
    usdCny: 2,
    reviewedAt: '2026-12-14T00:00:00.000Z',
};
function show(conditions: Partial<TieredPricingDetails>, ref = reference) {
    const details: TieredPricingDetails = {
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
                rates: { input: 2, output: 6, cache_read: null, cache_write: null, cache_write_1h: null },
            },
        ],
        ...conditions,
    };
    const price = { input_cny_per_1m: 2, output_cny_per_1m: 6, per_image_cny: null, billing_details: details };
    return renderToStaticMarkup(
        <PlazaReference price={price} reference={ref} en={false} current image={false} dynamic />,
    );
}

describe('partial plaza references', () => {
    it('compares a fixed tiered expression by item, not as a whole-group discount', () => {
        const html = show({});
        expect(html).toContain('部分规格 · 1/2');
        expect(html).toContain('逐项对比');
        expect(html).toContain('省 75%');
        expect(html).not.toContain('输出');
    });
    it('keeps the USD reference without making claims for missing FX or conditional prices', () => {
        for (const html of [
            show({}, { ...reference, usdCny: null }),
            show({ request_multipliers: [{ source: 'param', path: 'mode', equals: 'fast', multiplier: 2 }] }),
            show({ scheduled_discount: { start: '01:00', end: '06:00', timezone: 'Asia/Shanghai', multiplier: 0.5 } }),
        ]) {
            expect(html).toContain('$4');
            expect(html).not.toMatch(/省 |逐项对比|同价/);
        }
    });
});
