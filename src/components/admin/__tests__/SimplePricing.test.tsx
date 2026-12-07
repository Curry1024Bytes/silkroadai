import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { SimplePricingView } from '@/lib/admin/pricing-simple';
import SimplePricing from '../SimplePricing';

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
