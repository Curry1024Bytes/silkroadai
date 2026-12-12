import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { SimplePricingView } from '@/lib/admin/pricing-simple';
import SimplePricing from '../SimplePricing';
import { PricingOverviewTable, overviewStatus } from '../PricingOverviewTable';

const fixture = vi.hoisted(() => ({
    view: null as SimplePricingView | null,
    selectedModel: null as string | null,
}));

vi.mock('react', async (load) => {
    const react = await load<typeof import('react')>();
    // Render the model editor with a loaded response in the Node-only test environment.
    return {
        ...react,
        useState: (initial: unknown) => {
            if (initial === 'tiers') return react.useState('models');
            if (initial === null && fixture.view) {
                const view = fixture.view;
                fixture.view = null;
                return react.useState(view);
            }
            if (initial === null && fixture.selectedModel) {
                const model = fixture.selectedModel;
                fixture.selectedModel = null;
                return react.useState(model);
            }
            return react.useState(initial);
        },
    };
});

it('shows the group name and description in the model list, model associations, and ratio reference', () => {
    fixture.selectedModel = 'upstream-model';
    fixture.view = {
        units: { base_fx: 1, ratio_unit: 1, quota_per_usd: 500_000 },
        tiers: [
            {
                id: 'group-id',
                key: 'sd-example-key',
                newapi_group: 'SD特惠',
                display_name: '按秒计费',
                ratio: 0.12,
                purchase_rate: null,
                active_keys: 0,
                customer_overrides: 0,
                model_count: 1,
                sale_rules_managed: false,
            },
        ],
        models: [],
        upstream_models: [
            {
                name: 'upstream-model',
                base: { mode: 'per_call', price: 1 },
                error: null,
                state: 'current',
                locked_completion: null,
                notes: [],
                used_by: [
                    {
                        model_id: 'model-id',
                        display_name: 'Example Model',
                        slug: 'catalog-model',
                        modality: 'video',
                        tier: 'sd-example-key',
                    },
                ],
            },
        ],
    };

    const html = renderToStaticMarkup(<SimplePricing isDark={false} en={false} />);

    expect(html.match(/>SD特惠<\/span><span[^>]*>按秒计费<\/span>/g)).toHaveLength(3);
    expect(html).toContain('×0.12');
    expect(html).not.toContain('sd-example-key');
});

it('shows independently editable resolution prices and the purchase price table', () => {
    fixture.selectedModel = 'gpt-image-2.6';
    fixture.view = {
        units: { base_fx: 1, ratio_unit: 2, quota_per_usd: 500_000 },
        tiers: [
            {
                id: 'images-id',
                key: 'images',
                newapi_group: 'gpt-img通用分组',
                display_name: '按张计费',
                ratio: 1,
                purchase_rate: null,
                active_keys: 0,
                customer_overrides: 0,
                model_count: 1,
                sale_rules_managed: false,
            },
        ],
        models: [],
        upstream_models: [
            {
                name: 'gpt-image-2.6',
                base: {
                    mode: 'image_resolution',
                    fallbackResolution: '4K',
                    cells: [
                        { resolution: '1K', price: 0.04 },
                        { resolution: '2K', price: 0.05 },
                        { resolution: '4K', price: 0.06 },
                    ],
                },
                error: null,
                state: 'current',
                locked_completion: null,
                notes: [],
                used_by: [
                    {
                        model_id: 'image-id',
                        slug: 'gpt-image-2.6',
                        display_name: 'GPT Image 2.6',
                        modality: 'image',
                        tier: 'images',
                    },
                ],
            },
        ],
    };
    const html = renderToStaticMarkup(<SimplePricing isDark={false} en={false} />);
    expect(html).toContain('图片分辨率（按张）');
    for (const resolution of ['1K', '2K', '4K']) expect(html).toContain(`${resolution} 主站售价(元/张)`);
    expect(html).toContain('各分组采购价与主站售价（元/张）');
    expect(html).toContain('¥0.04');
    expect(html).toContain('¥0.05');
    expect(html).toContain('¥0.06');
});

it('renders only mapped prices, counts drafts separately and keeps real billing errors visible', () => {
    const tiers = ['SD特惠', 'Wan 3.0', '图片模型'].map((name) => ({
        id: name,
        key: name,
        newapi_group: name,
        display_name: name,
        ratio: 1,
        purchase_rate: null,
        active_keys: 0,
        customer_overrides: 0,
        model_count: 1,
        sale_rules_managed: false,
    }));
    const draft = {
        tier: '图片模型',
        upstream_model: 'image',
        status: 'unpriced' as const,
        pending: true,
        expected: null,
        catalog: null,
        diffs: [],
    };
    expect(overviewStatus(draft)).toBe('draft');
    expect(overviewStatus({ ...draft, status: 'invalid' })).toBe('issue');
    expect(overviewStatus({ ...draft, pending: false })).toBe('issue');
    const cells = tiers.slice(0, 2).map((tier, index) => ({
        tier: tier.key,
        upstream_model: 'video',
        status: 'ok' as const,
        diffs: [],
        catalog: null,
        expected: {
            input_cny_per_1m: null,
            output_cny_per_1m: null,
            per_image_cny: null,
            billing_details: {
                version: 1 as const,
                mode: 'media' as const,
                unit: 'cny_per_second' as const,
                default_price: index ? 0.864 : 0.96,
                resolution_prices: {},
            },
        },
    }));
    const view: SimplePricingView = {
        units: { base_fx: 1, ratio_unit: 2, quota_per_usd: 500000 },
        tiers,
        upstream_models: [],
        models: [
            { id: 'a', slug: 'video', display_name: 'Video', modality: 'video', vendor: 'example', cells },
            { id: 'b', slug: 'image', display_name: 'image', modality: 'image', vendor: 'example', cells: [draft] },
        ],
    };
    const html = renderToStaticMarkup(<PricingOverviewTable view={view} en={false} isDark={false} actions={null} />);
    expect(html.match(/<tbody/g)).toHaveLength(3);
    expect(html.match(/>Video<\/div>/g)).toHaveLength(2);
    expect(html.match(/>image<\/div>/g)).toHaveLength(1);
    expect(html).toContain('¥0.864');
    expect(html).toContain('¥0.96');
    expect(html).toContain('按秒');
    expect(html).toContain('待定价');
    expect(html).toMatch(/待处理<span[^>]*>0</);
    expect(html).toMatch(/草稿<span[^>]*>1</);
});
