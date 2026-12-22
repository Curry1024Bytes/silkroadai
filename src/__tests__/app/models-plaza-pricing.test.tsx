import { describe, expect, it, vi } from 'vitest';
// Canvas rendering is verified in the browser; keep real pricing components in this Node test.
vi.mock('@visactor/react-vchart', () => ({ VChart: () => null }));
import { renderToString } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PricingData, PricingModel } from '@newapi/features/pricing/types';
import type { PerformanceSummary } from '@newapi/features/performance-metrics/types';
import {
    billingUnitCounts,
    filterAndSortModels,
    filterByBillingUnit,
    vendorFacets,
} from '@newapi/features/pricing/lib/filters';
import { usePricingData } from '@newapi/features/pricing/hooks/use-pricing-data';
import '@newapi/i18n/config';
import { ModelCard } from '@newapi/features/pricing/components/model-card';
import { ModelPriceCell } from '@newapi/features/pricing/components/model-price-cell';
import { ModelDetailsContent } from '@newapi/features/pricing/components/model-details';
import { ModelDetailsApi } from '@newapi/features/pricing/components/model-details-api';
import { PlazaCachedPrice, PlazaPriceDetails, PlazaPriceSummary } from '@/app/models/plaza-prices';
import { tariffLabel, tariffUnits, withFixedBillingUnit } from '@/lib/models/tariff-display';
import { formatPlazaTokenAmount, plazaQuote } from '@/lib/models/plaza-pricing';
import type { TierPricing } from '@/lib/models/machine-catalog';

const tiers = [
    { key: 'retail', label: '标准档', isDefault: true },
    { key: 'deal', label: '优惠档', isDefault: false },
];
const regular: TierPricing = { input_cny_per_1m: 3, output_cny_per_1m: 8, per_image_cny: null };
function model(
    name = 'gpt-5.5',
    prices: Record<string, TierPricing | null> = { retail: regular, deal: { ...regular, input_cny_per_1m: 0 } },
): PricingModel {
    return {
        id: 1,
        model_name: name,
        enable_groups: Object.keys(prices),
        portal: { type: 'chat', tiers, pricesByTier: prices },
    };
}
const filters = {
    search: '',
    vendor: 'all',
    group: 'all',
    quotaType: 'all',
    endpointType: 'all',
    tag: 'all',
    sortBy: 'price-low',
};

function renderModelViews(value: PricingModel, selectedGroup?: string, summary?: PerformanceSummary) {
    const client = new QueryClient();
    if (summary) {
        client.setQueryData(['perf-metrics', value.model_name], {
            success: true,
            data: { model_name: value.model_name, summary, groups: [] },
        });
    }
    const card = renderToString(
        <QueryClientProvider client={client}>
            <ModelCard model={value} selectedGroup={selectedGroup} onClick={() => {}} />
        </QueryClientProvider>,
    );
    const cell = renderToString(<ModelPriceCell model={value} options={{ selectedGroup }} />);
    const details = renderToString(
        <QueryClientProvider client={client}>
            <ModelDetailsContent
                model={value}
                selectedGroup={selectedGroup}
                groupRatio={{}}
                usableGroup={{}}
                endpointMap={{}}
                autoGroups={[]}
                priceRate={7}
                usdExchangeRate={7}
                tokenUnit="M"
            />
        </QueryClientProvider>,
    );
    client.clear();
    return { card, cell, details };
}

describe('model plaza exact Portal tariffs', () => {
    it('keeps small nonzero prices exact when switching to per-thousand token units', () => {
        expect(formatPlazaTokenAmount(0.000000000001, 'K')).toBe('0.000000000000001');
        expect(formatPlazaTokenAmount(1000, 'K')).toBe('1');
        expect(formatPlazaTokenAmount(0, 'K')).toBe('0');
    });
    it('uses the same exact quote in the adopted upstream card, table price cell and details', () => {
        const { card, cell, details } = renderModelViews(model(), 'deal');
        for (const html of [card, cell, details]) {
            expect(html).toContain('¥0');
            expect(html).toContain('优惠档');
            expect(html).not.toContain('¥3');
        }
    });

    it('keeps model text separate from the priced group and shows selected notes once per detail', () => {
        const value = model();
        value.description = '用于代码审查。\n支持多轮对话。\n也可生成测试。';
        const retail = '适合日常使用。';
        const deal = '适合非实时任务。\n高峰时段可能排队。';
        value.portal = {
            ...value.portal!,
            tiers: [
                { ...tiers[0], description: retail },
                { ...tiers[1], description: deal },
            ],
        };
        const initial = renderModelViews(value);
        for (const html of [initial.card, initial.cell]) {
            expect(html).toContain(retail);
            expect(html).not.toContain(deal);
        }
        for (const note of [retail, deal]) expect(initial.details.split(note)).toHaveLength(2);
        const selected = renderModelViews(value, 'deal');
        for (const html of [selected.card, selected.cell]) {
            expect(html).not.toContain(retail);
            expect(html).not.toContain(deal);
        }
        expect(selected.card).toContain(value.description);
        expect(selected.details).toContain(value.description);
        expect(selected.details.split(deal)).toHaveLength(2);
        expect(selected.details).not.toContain(retail);
    });

    it('does not replace missing model descriptions with vendor text or placeholders', () => {
        const { card, details } = renderModelViews({
            ...model(),
            description: '  ',
            vendor_description: '厂商简介示例',
        });
        for (const html of [card, details]) {
            expect(html).not.toMatch(/厂商简介示例|暂无描述|No description available|模型描述|Model description/);
        }
    });

    it('highlights one current group before the official reference and keeps the selected group alone', () => {
        const value = model();
        value.portal!.breakdownByTier = { retail: { base: { ...regular, input_cny_per_1m: 20 }, dynamic: false } };
        const html = renderToString(<PlazaPriceDetails model={value} />);
        expect(html.match(/aria-current="true"/g)).toHaveLength(1);
        expect(html).toMatch(/aria-label="标准档价格"[^>]*aria-current="true"/);
        expect(html.match(/>当前分组</g)).toHaveLength(1);
        expect(html).toContain('¥20');
        expect(html.indexOf('>当前分组<')).toBeLessThan(html.indexOf('基础价格（官方价）'));
        expect(html).not.toContain('暂无已确认的官方价');

        const selected = renderToString(<PlazaPriceDetails model={value} selectedGroup="deal" />);
        expect(selected).toMatch(/aria-label="优惠档价格"[^>]*aria-current="true"/);
        expect(selected).not.toMatch(/>当前分组<|标准档|¥20/);
        expect(selected).not.toMatch(/暂无已确认的官方价|基础价格（官方价）|厂商官方参考价/);
    });

    it('compares every group independently and only shows a shared saving for identical ratios', () => {
        const value = model();
        const reference = {
            currency: 'USD' as const,
            reviewedAt: '2026-12-14T00:00:00.000Z',
            rates: { 'token::input': 3, 'token::output': 8 },
            sources: { 'token::input': 'both' as const, 'token::output': 'both' as const },
            usdCny: 2,
        };
        value.portal!.reference = reference;
        const html = renderToString(<PlazaPriceDetails model={value} />);
        expect(html.match(/厂商官方参考价/g)).toHaveLength(2);
        expect(html.match(/省 50%/g)).toHaveLength(2);
        expect(html.match(/逐项对比/g)).toHaveLength(1);
        expect(html).toContain('省 100%');
        expect(html).toContain('BaseLLM + models.dev');
        value.portal!.reference = { ...reference, usdCny: null };
        const withoutFx = renderToString(<PlazaPriceDetails model={value} selectedGroup="deal" />);
        expect(withoutFx).toContain('厂商官方参考价');
        expect(withoutFx).not.toMatch(/展示汇率|省 |逐项对比|标准档/);
    });
    it('hides unavailable overview metrics and retains a measured zero success rate', () => {
        const value = model();
        expect(renderModelViews(value).details).not.toMatch(/模型表现 · 最近 24 小时|吞吐量|平均延迟|成功率/);
        const { details } = renderModelViews(value, undefined, { success_rate: 0, avg_tps: 0, avg_latency_ms: 0 });
        expect(details).toContain('模型表现 · 最近 24 小时');
        expect(details).toContain('0.00%');
    });

    it('uses a named default tariff instead of the lowest group price; selection is exact', () => {
        const value = model();
        expect(plazaQuote(value)?.tier?.key).toBe('retail');
        const card = renderToString(<PlazaPriceSummary model={value} />);
        expect(card).toContain('标准档');
        expect(card).toContain('¥3');
        expect(card).not.toContain('优惠档');
        const selected = renderToString(<PlazaPriceSummary model={value} selectedGroup="deal" />);
        expect(selected).toContain('优惠档');
        expect(selected).toContain('¥0');
        expect(selected).not.toContain('¥3');
        expect(renderToString(<PlazaPriceDetails model={value} selectedGroup="deal" />)).toContain('¥0');
    });
    it('only offers the selected vendor’s groups, with distinct multipliers in numeric order', () => {
        const catalogTiers = [
            { ...tiers[0], multiplier: 1 },
            { ...tiers[1], multiplier: 0.5 },
            { key: 'other', label: '其他厂商专属', isDefault: false, multiplier: 0.1 },
            { key: 'fast', label: '高速档', isDefault: false, multiplier: 0.5 },
        ];
        const models = [
            { ...model('claude-sonnet', { retail: regular, deal: regular }), vendor_name: 'Anthropic' },
            { ...model('claude-opus', { fast: regular }), vendor_name: 'Anthropic' },
            { ...model('gpt-5.5', { retail: regular, other: regular }), vendor_name: 'OpenAI' },
        ];
        models[0].portal!.tiers = [{ ...tiers[0], billingUnits: ['token'] }, catalogTiers[1]];
        models[1].portal!.tiers = [catalogTiers[3]];
        models[2].portal!.tiers = [{ ...tiers[0], multiplier: 0.2 }, catalogTiers[2]];
        expect(vendorFacets(models, catalogTiers, 'all')).toMatchObject({ groups: [], multipliers: [] });
        const selected = vendorFacets(models, catalogTiers, 'Anthropic');
        expect(selected.counts.get('Anthropic')).toBe(2);
        expect(selected.groups.map((tier) => tier.key)).toEqual(['retail', 'deal', 'fast']);
        expect(selected.multipliers).toEqual([0.5]);
        expect(tariffLabel(selected.groups[0])).toBe('');
        expect(vendorFacets(models, catalogTiers, 'OpenAI').multipliers).toEqual([0.1, 0.2]);
    });

    it('shows the neutral Anthropic group in both the vendor facets and the multiplier filter', () => {
        const value = model('claude-fable-5', { retail: regular });
        value.vendor_name = 'Anthropic';
        value.portal!.tiers = [{ ...tiers[0], multiplier: 1, billingUnits: ['token'] }];
        const facets = vendorFacets([value], tiers, 'Anthropic');
        expect(facets.multipliers).toEqual([1]);
        expect(tariffLabel(facets.groups[0])).toBe('×1');
        expect(renderModelViews(value, 'retail').card).not.toContain('按 Token');
    });

    it('summarizes the exact multiplier while retaining unit metadata and other options', () => {
        const token = model('gpt-5.5', { retail: regular });
        token.vendor_name = 'OpenAI';
        token.portal!.tiers = [{ ...tiers[0], multiplier: 1, billingUnits: ['token'] }];
        const image = model('dall-e', {
            retail: { input_cny_per_1m: null, output_cny_per_1m: null, per_image_cny: 0.24 },
        });
        image.vendor_name = 'OpenAI';
        image.portal!.tiers = [{ ...tiers[0], multiplier: 0.8, billingUnits: ['image'] }];
        const other = model('audio');
        other.vendor_name = 'Other';
        other.portal!.tiers = [{ ...tiers[0], multiplier: 1, billingUnits: ['call'] }];
        const facets = (ratio: string) => vendorFacets([token, image, other], tiers, 'OpenAI', ratio);
        const selected = facets('1');
        expect(selected.multipliers).toEqual([0.8, 1]);
        expect(tariffLabel(selected.groups[0])).toBe('×0.8–×1');
        expect(tariffLabel(selected.visibleGroups[0])).toBe('×1');
        expect(tariffLabel(facets('0.8').visibleGroups[0])).toBe('×0.8');
        expect(facets('0.9')).toMatchObject({ multiplierFilter: 'all', visibleGroups: selected.groups });
    });

    it('displays a range but matches only actual model rates in the selected vendor and group', () => {
        const values = [1, 0.528, 0.414, 0.528].map((multiplier, i) => {
            const value = model('claude-' + i, { retail: regular });
            value.vendor_name = 'Anthropic';
            value.portal!.tiers = [{ ...tiers[0], multiplier }];
            return value;
        });
        const facets = vendorFacets(values, tiers, 'Anthropic');
        expect(facets.multipliers).toEqual([0.414, 0.528, 1]);
        expect(tariffLabel(facets.groups[0])).toBe('×0.414–×1');
        const matched = (multiplier: string) =>
            filterAndSortModels(values, { ...filters, vendor: 'Anthropic', group: 'retail', multiplier });
        expect(matched('0.45')).toEqual([]);
        expect(matched('1').map((m) => m.model_name)).toEqual(['claude-0']);
        expect(matched('0.414').map((m) => m.model_name)).toEqual(['claude-2']);
        expect(matched('0.528')).toHaveLength(2);
    });
    it('filters by one billing unit using the selected quote or the default quote for all groups', () => {
        const tokenDefault = model('token-default');
        tokenDefault.vendor_name = 'OpenAI';
        tokenDefault.portal!.tiers = [
            { ...tiers[0], multiplier: 1, billingUnits: ['token'] },
            { ...tiers[1], multiplier: 0.8, billingUnits: ['image'] },
        ];
        const imageDefault = model('image-default');
        imageDefault.vendor_name = 'OpenAI';
        imageDefault.portal!.tiers = [
            { ...tiers[0], multiplier: 1, billingUnits: ['image'] },
            { ...tiers[1], multiplier: 0.8, billingUnits: ['token'] },
        ];

        expect(filterByBillingUnit([tokenDefault, imageDefault], 'token').map((row) => row.model_name)).toEqual([
            'token-default',
        ]);
        expect(filterByBillingUnit([tokenDefault, imageDefault], 'image').map((row) => row.model_name)).toEqual([
            'image-default',
        ]);
        expect(filterByBillingUnit([tokenDefault, imageDefault], 'call').map((row) => row.model_name)).toEqual([
            'image-default',
        ]);
        expect(filterByBillingUnit([tokenDefault], 'image', 'deal')).toEqual([tokenDefault]);
        expect(filterByBillingUnit([tokenDefault], 'invalid')).toEqual([]);
        expect(billingUnitCounts([tokenDefault, imageDefault], 'OpenAI', 'all')).toEqual(
            new Map([
                ['token', 1],
                ['call', 1],
            ]),
        );
        expect(
            filterAndSortModels([tokenDefault, imageDefault], { ...filters, billingUnit: 'image' }).map(
                (row) => row.model_name,
            ),
        ).toEqual(['image-default']);
    });
    it.each([
        ['token', '按 Token', '百万 token'],
        ['call', '按次', '/ 次'],
        ['image', '按次', '/ 次'],
        ['second', '按秒', '/ 秒'],
    ])('shows the group ×1 and preserves the actual %s price detail', (unit, label, detail) => {
        const scalar = { input_cny_per_1m: null, output_cny_per_1m: null, per_image_cny: 0.24 };
        const price: TierPricing =
            unit === 'token'
                ? regular
                : unit === 'second'
                  ? {
                        ...scalar,
                        per_image_cny: null,
                        billing_details: {
                            version: 1,
                            mode: 'media',
                            unit: 'cny_per_second',
                            default_price: 0.24,
                            resolution_prices: {},
                        },
                    }
                  : withFixedBillingUnit(scalar, unit);
        const value = model('gpt-image', { retail: price });
        value.portal!.type = 'image-gen';
        value.portal!.tiers = [{ ...tiers[0], billingUnits: tariffUnits(price) }];
        for (const html of Object.values(renderModelViews(value))) {
            expect(html).not.toContain(label);
            expect(html).not.toMatch(/分组倍率|×1</);
        }
        value.portal!.tiers = [{ ...value.portal!.tiers[0], multiplier: 1 }];
        const views = renderModelViews(value);
        for (const html of Object.values(views)) {
            expect(html).toMatch(/×(?:<!-- -->)?1/);
            expect(html).not.toContain(label);
        }
        expect(views.details).toContain(detail);
    });
    it('does not erase separate verified or dedicated prices when showing the unit', () => {
        const value = model();
        value.portal!.tiers = [{ ...tiers[0], multiplier: 0.8, billingUnits: ['token'] }];
        value.portal!.breakdownByTier = { retail: { base: regular, dynamic: false, groupMultiplier: 0.6 } };
        const card = renderModelViews(value).card;
        expect(card).not.toContain('按 Token');
        expect(card).toContain('标准售价倍率');
        expect(card).toMatch(/×(?:<!-- -->)?0\.6<\/strong>/);
        value.portal!.pricesByTier.retail = {
            ...regular,
            customer_pricing: {
                basis: 'official',
                scope: 'model',
                multiplier: 0.75,
                public_official_multiplier: 0.6,
                official_multiplier: 0.75,
            },
        };
        for (const html of Object.values(renderModelViews(value))) {
            expect(html).not.toContain('按 Token');
            expect(html).toContain('×0.8');
            expect(html).toContain('专属倍率:0.75x');
        }
    });

    it('filters models by the selected vendor, group, and configured multiplier and labels the ratio in details', () => {
        const anthropic = model('claude-sonnet');
        anthropic.vendor_name = 'Anthropic';
        anthropic.portal!.tiers = [
            { ...tiers[0], multiplier: 0.2 },
            { ...tiers[1], multiplier: 0.5 },
        ];
        const openai = model('gpt-5.5');
        openai.vendor_name = 'OpenAI';
        openai.portal!.tiers = anthropic.portal!.tiers;

        const matches = filterAndSortModels([anthropic, openai], {
            ...filters,
            vendor: 'Anthropic',
            multiplier: '0.5',
        });
        expect(matches.map((row) => row.model_name)).toEqual(['claude-sonnet']);
        expect(matches[0].enable_groups).toEqual(['deal']);
        expect(plazaQuote(matches[0])).toMatchObject({ tier: { key: 'deal' }, price: { input_cny_per_1m: 0 } });
        expect(renderToString(<PlazaPriceDetails model={matches[0]} />)).not.toContain('标准档');
        expect(plazaQuote(anthropic)?.tier?.key).toBe('retail');
        expect(anthropic.enable_groups).toEqual(['retail', 'deal']);
        expect(
            filterAndSortModels([anthropic, openai], {
                ...filters,
                vendor: 'Anthropic',
                group: 'retail',
                multiplier: '0.5',
            }),
        ).toEqual([]);

        const summary = renderToString(<PlazaPriceSummary model={anthropic} />);
        const details = renderToString(<PlazaPriceDetails model={anthropic} />);
        expect(summary).toContain('分组倍率');
        expect(summary).toContain('0.2</strong>');
        expect(details).toContain('分组倍率');
        expect(details).toContain('0.5</strong>');
    });

    it('retains exact membership with missing prices and never falls back for an unknown group', () => {
        const value = model('gpt-5.5', { retail: null, deal: regular });
        expect(renderToString(<PlazaPriceSummary model={value} />)).toContain('未定价');
        expect(renderToString(<PlazaPriceSummary model={value} selectedGroup="unknown" />)).not.toContain('¥');
        expect(filterAndSortModels([value], { ...filters, group: 'retail' })).toHaveLength(1);
        expect(filterAndSortModels([value], { ...filters, group: 'unknown' })).toEqual([]);
    });
    it('sorts using the selected group quote while keeping missing prices last in both directions', () => {
        const a = model('a', { retail: regular, deal: { ...regular, input_cny_per_1m: 1 } });
        const b = model('b', {
            retail: { ...regular, input_cny_per_1m: 1 },
            deal: { ...regular, input_cny_per_1m: 4 },
        });
        const missing = model('missing', { retail: null, deal: null });
        expect(filterAndSortModels([a, missing, b], filters).map((row) => row.model_name)).toEqual([
            'b',
            'a',
            'missing',
        ]);
        expect(
            filterAndSortModels([a, missing, b], { ...filters, group: 'deal' }).map((row) => row.model_name),
        ).toEqual(['a', 'b', 'missing']);
        expect(
            filterAndSortModels([a, missing, b], { ...filters, group: 'deal', sortBy: 'price-high' }).map(
                (row) => row.model_name,
            ),
        ).toEqual(['b', 'a', 'missing']);
    });
    it('retains both token tiers, strict boundaries, cache reads and 5-minute/1-hour writes', () => {
        const price: TierPricing = {
            ...regular,
            billing_details: {
                version: 1,
                mode: 'tiered_token',
                unit: 'cny_per_million_tokens',
                semantics: 'whole_request',
                tiers: [
                    {
                        name: 'short',
                        min_input_tokens: null,
                        max_input_tokens: 272000,
                        min_inclusive: false,
                        max_inclusive: true,
                        rates: { input: 0, output: 8, cache_read: 0, cache_write: 0.5, cache_write_1h: 1.2 },
                    },
                    {
                        name: 'long',
                        min_input_tokens: 272000,
                        max_input_tokens: null,
                        min_inclusive: false,
                        max_inclusive: false,
                        rates: { input: 6, output: 12, cache_read: 0.4, cache_write: 1, cache_write_1h: 2.4 },
                    },
                ],
            },
        };
        const value = model('gpt-5.5', { retail: price });
        const details = renderToString(<PlazaPriceDetails model={value} />);
        for (const text of ['≤ 272,000', '&gt; 272,000', '¥0', '¥6', '¥2.4', '缓存读取', '5 分钟', '1 小时'])
            expect(details).toContain(text);
        const cached = renderToString(<PlazaCachedPrice model={value} />);
        expect(cached).toContain('¥0');
        expect(cached).toContain('≤ 272,000');
        const summary = renderToString(<PlazaPriceSummary model={value} tokenUnit="K" />);
        expect(summary).toContain('元 / 千 token');
        expect(summary).toContain('¥0.008');
    });
    it.each([
        ['cny_per_image', '次'],
        ['cny_per_second', '秒'],
        ['cny_per_request', '次'],
    ] as const)('retains %s specifications and cross-midnight conditions', (unit, label) => {
        const price: TierPricing = {
            ...regular,
            billing_details: {
                version: 1,
                mode: 'media',
                unit,
                default_price: null,
                resolution_prices: { '720p': 1, '1080p': 1.5 },
                scheduled_discount: { start: '22:00', end: '08:00', timezone: 'Asia/Shanghai', multiplier: 0.5 },
            },
        };
        const value = model('seedance-2.0', { retail: price });
        const html = renderToString(<PlazaPriceDetails model={value} />);
        for (const text of ['720p', '1080p', '¥1.5', '22:00', '08:00', '北京时间', label]) expect(html).toContain(text);
        expect(renderToString(<PlazaPriceSummary model={value} />)).toContain('常规价 · 720p');
    });
    it('renders 4K seconds and collapses equal SD reference tariffs in summaries and details', () => {
        const video = model('sd-2.5', {
            retail: {
                ...regular,
                billing_details: {
                    version: 1,
                    mode: 'media',
                    unit: 'cny_per_second',
                    default_price: null,
                    resolution_prices: { '720p': 0.6, '4k': 1.2 },
                    reference_video_prices: { '720p': 0.6 },
                },
            },
        });
        const detail = renderToString(<PlazaPriceDetails model={video} />);
        expect(detail).toContain('720p：¥0.6 / 秒');
        expect(detail).toContain('4k · 无参考视频：¥1.2 / 秒');
        expect(plazaQuote(video)?.summary?.rates).toEqual([{ label: '价格', amount: 0.6 }]);
    });
    it('shows an SD video request with a priced resolution and the customer model ID', () => {
        const video = model('sd-2.0-fast-官方版');
        video.portal = { ...video.portal!, type: 'video', sdVideoRequest: { resolution: '720p', duration: 5 } };
        video.supported_endpoint_types = ['openai-video'];
        const html = renderToString(
            <ModelDetailsApi
                model={video}
                endpointMap={{ 'openai-video': { path: '/v1/video/generations', method: 'POST' } }}
            />,
        );
        expect(html).toContain('/v1/videos');
        expect(html).toContain('sd-2.0-fast-官方版');
        expect(html).toContain('&quot;resolution&quot;: &quot;720p&quot;');
        expect(html).toContain('&quot;duration&quot;: 5');
        expect(html).not.toContain('messages');
        expect(html).toContain('请将环境变量 LLMROUTE_API_KEY 设为你的 API Key。');
        expect(html).not.toContain('YOUR_API_KEY');
    });
    it('keeps image token components distinct from per-image prices', () => {
        const price: TierPricing = {
            ...regular,
            billing_details: {
                version: 1,
                mode: 'component_token',
                unit: 'cny_per_million_tokens',
                rates: { input: 5, output: 30, cache_read: 0.5, image_input: 10, image_cache_read: 1 },
            },
        };
        const value = model('gpt-image-2', { retail: price });
        const detail = renderToString(<PlazaPriceDetails model={value} />);
        for (const text of ['文本输入', '图片输入', '图片缓存读取', '¥10', '百万 token'])
            expect(detail).toContain(text);
    });
    it('hides a previously loaded quote after a background read error', async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const data: PricingData = {
            success: true,
            data: [model()],
            vendors: [],
            group_ratio: {},
            usable_group: {},
            supported_endpoint: {},
            auto_groups: [],
            portal_viewer_key: 'customer-a',
            portal_tiers: tiers,
        };
        const key = ['pricing', 'customer-a'];
        client.setQueryData(key, data);
        await client
            .fetchQuery({ queryKey: key, queryFn: () => Promise.reject(new Error('price unavailable')) })
            .catch(() => {});
        function Snapshot() {
            const state = usePricingData(data);
            return (
                <span>
                    {state.error ? 'unavailable' : 'ready'}:{state.models.length}
                </span>
            );
        }
        expect(
            renderToString(
                <QueryClientProvider client={client}>
                    <Snapshot />
                </QueryClientProvider>,
            ),
        ).toContain('unavailable<!-- -->:<!-- -->0');
        client.clear();
    });
});
