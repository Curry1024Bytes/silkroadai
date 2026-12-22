import {
    AIGAS_SEEDANCE_CALL_MODELS,
    AIGAS_SEEDANCE_CALL_GROUP,
    AIGAS_SEEDANCE_CALL_PLUGIN_KEY,
} from '@/lib/aigas-seedance-call';
import { afterEach, describe, expect, it, vi } from 'vitest';

const forbiddenIo = vi.hoisted(() => ({ getOption: vi.fn(), putOption: vi.fn(), findFirst: vi.fn() }));
vi.mock('@/lib/newapi/client', () => ({ getOption: forbiddenIo.getOption, putOption: forbiddenIo.putOption }));
vi.mock('@/lib/db', () => ({ prisma: { channelGroup: { findFirst: forbiddenIo.findFirst } } }));

import {
    buildNewApiSyncPlan,
    currentSyncPrice,
    validSyncPrice,
    type SyncGroup,
    type SyncModel,
    type SyncPrice,
    type SyncState,
} from '@/lib/admin/newapi-sync-plan';
import type { NewApiSyncSource, SyncChannel } from '@/lib/admin/newapi-sync-source';
import { CHAT_FX, IMAGE_FX } from '@/lib/newapi/pricing-sync';

const NOW = Date.parse('2026-09-11T08:00:00.000Z');
const TIER = 'gpt特惠分组';
const GROUP = 'GPT-特惠反代';
const MODEL = 'gpt-5.4';
const rounded = (value: number) => Number(value.toFixed(4));

function group(overrides: Partial<SyncGroup> = {}): SyncGroup {
    return {
        id: 'group-1',
        key: TIER,
        display_name: '特惠',
        newapi_group: GROUP,
        newapi_channel_ids: [6],
        enabled: true,
        is_default: true,
        billing_unit: 'token',
        tier_level: 1,
        updated_at: '2026-09-10T08:00:00.000Z',
        ...overrides,
    };
}
function model(overrides: Partial<SyncModel> = {}): SyncModel {
    return {
        id: 'model-1',
        slug: MODEL,
        display_name: 'GPT 5.4',
        vendor: 'openai',
        modality: 'chat',
        enabled: true,
        archived: false,
        sort_order: 3,
        upstream_map: { [TIER]: { channel_id: 6, upstream_model: MODEL } },
        pending_upstream_map: {},
        pricing_draft: false,
        updated_at: '2026-09-10T08:00:00.000Z',
        ...overrides,
    };
}
function price(overrides: Partial<SyncPrice> = {}): SyncPrice {
    return {
        id: 'price-1',
        model_id: 'model-1',
        tier: TIER,
        effective_from: '2026-09-10T08:00:00.000Z',
        input_cny_per_1m: 1,
        output_cny_per_1m: 4,
        per_image_cny: null,
        cost_cny_per_1m: 0.15,
        ...overrides,
    };
}
function channel(overrides: Partial<SyncChannel> = {}): SyncChannel {
    return { id: 6, name: 'GPT channel', status: 1, groups: [GROUP], models: [MODEL], ...overrides };
}
function state(overrides: Partial<SyncState> = {}): SyncState {
    return { groups: [group()], models: [model()], prices: [], ...overrides };
}
function source(overrides: Partial<NewApiSyncSource> = {}): NewApiSyncSource {
    return {
        groups: { [GROUP]: '特惠' },
        channels: [channel()],
        prices: {
            modelRatio: JSON.stringify({ [MODEL]: 0.5 }),
            completionRatio: JSON.stringify({ [MODEL]: 4 }),
            modelPrice: '{}',
            groupRatio: JSON.stringify({ [GROUP]: 0.2 }),
        },
        ...overrides,
    };
}

afterEach(() => {
    expect(forbiddenIo.getOption).not.toHaveBeenCalled();
    expect(forbiddenIo.putOption).not.toHaveBeenCalled();
    expect(forbiddenIo.findFirst).not.toHaveBeenCalled();
});

const ready = () => rounded(0.5 * CHAT_FX * 0.2);
const livePrice = () => price({ input_cny_per_1m: ready(), output_cny_per_1m: rounded(ready() * 4) });
function withExternal(overrides: { ratio?: boolean; groups?: Record<string, string> } = {}): NewApiSyncSource {
    const upstream = source({
        groups: { [GROUP]: '特惠', ...(overrides.groups ?? { 外接: '外接档' }) },
        channels: [
            channel(),
            ...Object.keys(overrides.groups ?? { 外接: '' }).map((name, index) =>
                channel({ id: 13 + index, name: `ext ${index}`, groups: [name], models: ['claude-new'] }),
            ),
        ],
    });
    const names = Object.keys(overrides.groups ?? { 外接: '' });
    upstream.prices.modelRatio = { [MODEL]: 0.5, 'claude-new': 1.5 };
    upstream.prices.completionRatio = { [MODEL]: 4, 'claude-new': 5 };
    upstream.prices.groupRatio = {
        [GROUP]: 0.2,
        ...(overrides.ratio === false ? {} : Object.fromEntries(names.map((name) => [name, 1]))),
    };
    return upstream;
}

describe('buildNewApiSyncPlan prices', () => {
    it('accepts image-resolution details in unified per-request groups', () => {
        const imagePrice = {
            input_cny_per_1m: null,
            output_cny_per_1m: null,
            per_image_cny: null,
            billing_details: {
                version: 1 as const,
                mode: 'media' as const,
                unit: 'cny_per_image' as const,
                default_price: null,
                resolution_prices: { '1K': 0.12 },
            },
        };
        const requestPrice = {
            ...imagePrice,
            billing_details: { ...imagePrice.billing_details, unit: 'cny_per_request' as const },
        };

        expect(validSyncPrice(imagePrice, 'call')).toBe(true);
        expect(validSyncPrice(imagePrice, 'image')).toBe(true);
        expect(validSyncPrice(requestPrice, 'call')).toBe(true);
        expect(validSyncPrice(requestPrice, 'image')).toBe(true);
    });

    it.each([
        ['aigas-seedance', 'sd-2-vip-720'],
        ['aigas-wan', 'wan3.0-480p-官方版'],
        ['vendor-x-video', 'new-provider-video'],
    ])(
        'publishes a %s fixed-second model as video only when its group has a unique eligible route',
        (taskPluginKey, slug) => {
            const catalog = state({ groups: [group({ billing_unit: 'second' })], models: [] });
            const aigas = channel({ models: [slug], taskPluginKey });
            const upstream = source({ channels: [aigas, channel({ id: 7, models: [slug], groups: ['elsewhere'] })] });
            upstream.prices.pluginBillingExpr = {
                [`${taskPluginKey}::${slug}`]: 'tier("base", u("seconds") * 0.24)',
            };
            const plan = buildNewApiSyncPlan(catalog, upstream, NOW);
            expect(plan.blocked).toBeNull();
            expect(plan.models).toHaveLength(1);
            expect(plan.models[0].next).toMatchObject({ slug, modality: 'video', enabled: true });
            expect(plan.prices[0]).toMatchObject({
                mapping: { channel_id: 6, upstream_model: slug },
                next: { billing_details: { unit: 'cny_per_second', default_price: 0.048 * IMAGE_FX } },
            });

            // A competing new-api route matters even if Portal does not register that channel in the tier.
            upstream.channels[1].groups = [GROUP];
            const ambiguous = buildNewApiSyncPlan(catalog, upstream, NOW);
            expect(ambiguous.models).toHaveLength(1);
            expect(ambiguous.models[0].next).toMatchObject({ enabled: false, pricing_draft: true, upstream_map: {} });
            expect(ambiguous.prices).toEqual([]);
            expect(ambiguous.warnings.join(' ')).toContain('渠道专属表达式');
        },
    );
    it('does not overwrite mirrored selectability or shared/disabled channel memberships', () => {
        const stamp = new Date(NOW).toISOString();
        const groups = [
            group({ upstream_synced_at: stamp, newapi_channel_ids: [6, 7] }),
            group({ id: 'g2', key: 'shared', newapi_group: 'shared', is_default: false, upstream_synced_at: stamp }),
            group({
                id: 'g3',
                key: 'empty',
                newapi_group: 'empty',
                is_default: false,
                upstream_synced_at: stamp,
                newapi_channel_ids: [],
            }),
        ];
        const upstream = source({ channels: [channel({ groups: [GROUP, 'shared'] }), channel({ id: 7, status: 2 })] });
        const plan = buildNewApiSyncPlan(state({ groups }), upstream, NOW);
        expect(plan.groups).toEqual([]);
        expect(plan.blocked).toBeNull();
        expect(groups[0].newapi_channel_ids).toEqual([6, 7]);
        expect(groups[2].enabled).toBe(true);
    });
    it('adds a missing catalog price from global model ratios', () => {
        const plan = buildNewApiSyncPlan(state(), source(), NOW);
        expect(plan.groups).toHaveLength(0);
        expect(plan.models).toHaveLength(0);
        expect(plan.prices).toHaveLength(1);
        expect(plan.prices[0]).toMatchObject({
            slug: MODEL,
            tier: TIER,
            current: null,
            next: { input_cny_per_1m: ready(), output_cny_per_1m: rounded(ready() * 4), per_image_cny: null },
            item: { kind: 'price', change: 'create', title: `GPT 5.4 · ${GROUP}`, group_description: '特惠' },
        });
        expect(plan.summary).toMatchObject({ prices_updated: 1, models_published: 0, models_unpublished: 0 });
        expect(plan.blocked).toBeNull();
    });

    it('labels audio input rates in the price sync preview', () => {
        const upstream = source();
        upstream.prices.billingMode = { [MODEL]: 'tiered_expr' };
        upstream.prices.billingExpr = {
            [MODEL]: 'tier("base", p * 8 + ai * 4 + c * 40)',
        };

        const plan = buildNewApiSyncPlan(state(), upstream, NOW);

        expect(plan.prices).toHaveLength(1);
        expect(plan.prices[0].item.after.join(' ')).toContain('音频输入 ¥');
        expect(plan.prices[0].item.after.join(' ')).not.toContain('undefined');
    });

    it('follows changed new-api prices as a new version and preserves current cost/history', () => {
        const prior = price();
        const input = state({ prices: [prior, price({ id: 'old', effective_from: '2026-08-01T00:00:00.000Z' })] });
        const before = structuredClone(input);
        const plan = buildNewApiSyncPlan(input, source(), NOW);
        expect(plan.prices[0].item.change).toBe('update');
        expect(plan.prices[0].current).toEqual(prior);
        expect(plan.prices[0].current?.cost_cny_per_1m).toBe(0.15);
        expect(input).toEqual(before);
    });

    it('counts identical prices as unchanged without adding another version', () => {
        const plan = buildNewApiSyncPlan(state({ prices: [livePrice()] }), source(), NOW);
        expect(plan.items).toEqual([]);
        expect(plan.unchanged).toEqual({ groups: 1, models: 1, prices: 1 });
    });

    it('does not default missing CompletionRatio into an apparently valid catalog price', () => {
        const upstream = source();
        upstream.prices.completionRatio = '{}';
        const plan = buildNewApiSyncPlan(state(), upstream, NOW);
        expect(plan.prices).toHaveLength(0);
        expect(plan.models).toHaveLength(0);
        expect(plan.warnings.join(' ')).toContain('CompletionRatio');
    });

    it('does not overwrite scheduled future prices or write an immediate competing version', () => {
        const plan = buildNewApiSyncPlan(
            state({
                prices: [
                    price(),
                    price({ id: 'future', effective_from: '2026-09-12T08:00:00.000Z', input_cny_per_1m: 9 }),
                ],
            }),
            source(),
            NOW,
        );
        expect(plan.prices).toEqual([]);
        expect(plan.warnings.join(' ')).toContain('未来生效价格');
    });

    it.each(['1k', '2k', '4k'])('preserves fixed image SKU %s even when new-api reports a different price', (size) => {
        const slug = `gpt-image-2-${size}`;
        const image = model({
            slug,
            modality: 'image',
            upstream_map: { [TIER]: { channel_id: 6, upstream_model: slug } },
        });
        const upstream = source({ channels: [channel({ models: [slug] })] });
        upstream.prices.modelPrice = JSON.stringify({ [slug]: 10 });
        const previous = price({ input_cny_per_1m: null, output_cny_per_1m: null, per_image_cny: 1.5 });
        const plan = buildNewApiSyncPlan(
            state({ groups: [group({ billing_unit: 'image' })], models: [image], prices: [previous] }),
            upstream,
            NOW,
        );
        expect(plan.prices).toEqual([]);
        expect(plan.unchanged.prices).toBe(1);
        expect(previous.per_image_cny).toBe(1.5);
    });

    it('does not invent or publish a fixed SKU missing its protected catalog price', () => {
        const slug = 'gpt-image-2-1k';
        const image = model({
            slug,
            modality: 'image',
            enabled: false,
            upstream_map: { [TIER]: { channel_id: 6, upstream_model: slug } },
        });
        const upstream = source({ channels: [channel({ models: [slug] })] });
        upstream.prices.modelPrice = { [slug]: 10 };
        const plan = buildNewApiSyncPlan(
            state({ groups: [group({ billing_unit: 'image' })], models: [image] }),
            upstream,
            NOW,
        );
        expect(plan.prices).toEqual([]);
        expect(plan.models).toEqual([]);
        expect(plan.warnings.join(' ')).toContain('固定图片规格');
    });

    it('converts an ordinary fixed image price using the configured group and image conversion', () => {
        const slug = 'grok-imagine-image';
        const image = model({
            slug,
            modality: 'image',
            upstream_map: { [TIER]: { channel_id: 6, upstream_model: slug } },
        });
        const upstream = source({ channels: [channel({ models: [slug] })] });
        upstream.prices.modelPrice = { [slug]: 0.12 };
        const plan = buildNewApiSyncPlan(
            state({ groups: [group({ billing_unit: 'image' })], models: [image] }),
            upstream,
            NOW,
        );
        expect(plan.prices[0].next).toEqual({
            input_cny_per_1m: null,
            output_cny_per_1m: null,
            per_image_cny: rounded(0.12 * IMAGE_FX * 0.2),
            billing_details: {
                version: 1,
                mode: 'media',
                unit: 'cny_per_image',
                default_price: rounded(0.12 * IMAGE_FX * 0.2),
                resolution_prices: {},
            },
        });
    });

    it('uses the group unit for image models instead of inferring the unit from modality', () => {
        const upstream = source({ channels: [channel({ models: ['gpt-image-2'] })] });
        upstream.prices.modelRatio = { 'gpt-image-2': 2.5 };
        upstream.prices.completionRatio = { 'gpt-image-2': 6 };
        const plan = buildNewApiSyncPlan(state({ models: [] }), upstream, NOW);
        expect(plan.prices[0].next).toMatchObject({
            input_cny_per_1m: rounded(2.5 * CHAT_FX * 0.2),
            output_cny_per_1m: rounded(2.5 * CHAT_FX * 6 * 0.2),
            per_image_cny: null,
        });
        expect(plan.models[0].next).toMatchObject({ enabled: true, pricing_draft: false });
    });

    it('flags per-request chat models instead of presenting a misleading per-image price', () => {
        const upstream = source();
        upstream.prices.modelPrice = { [MODEL]: 0.12 };
        const plan = buildNewApiSyncPlan(state(), upstream, NOW);
        expect(plan.prices).toEqual([]);
        expect(plan.warnings.join(' ')).toContain('ModelPrice');
    });
});

describe('buildNewApiSyncPlan follows new-api channels', () => {
    it('imports an unpriced model as a disabled administrative candidate with no live mapping or price', () => {
        const upstream = source({ channels: [channel({ models: [MODEL, 'claude-new'] })] });
        upstream.prices.modelRatio = { [MODEL]: 0.5 };
        upstream.prices.completionRatio = { [MODEL]: 4 };
        const plan = buildNewApiSyncPlan(state({ prices: [livePrice()] }), upstream, NOW);
        const draft = plan.models.find((change) => change.next.slug === 'claude-new')!;
        expect(draft.item.change).toBe('pending');
        expect(draft.next).toMatchObject({
            enabled: false,
            pricing_draft: true,
            upstream_map: {},
            pending_upstream_map: {
                [TIER]: { channel_id: 6, upstream_model: 'claude-new' },
            },
        });
        expect(plan.prices).toEqual([]);
        expect(plan.summary).toMatchObject({ models_pending: 1, models_published: 0 });
    });

    it('keeps an additional unpriced tier out of an already-sold model’s public map', () => {
        const upstream = withExternal();
        upstream.channels[1].models = [MODEL];
        upstream.prices.groupRatio = { [GROUP]: 0.2 }; // new tier cannot be priced yet
        const mirror = new Date(NOW).toISOString();
        const groups = [
            group({ upstream_synced_at: mirror }),
            group({
                id: 'group-2',
                key: 'added',
                newapi_group: '外接',
                newapi_channel_ids: [13],
                is_default: false,
                upstream_synced_at: mirror,
            }),
        ];
        const plan = buildNewApiSyncPlan(state({ groups, prices: [livePrice()] }), upstream, NOW);
        expect(plan.models[0].next).toMatchObject({
            enabled: true,
            pricing_draft: false,
            upstream_map: { [TIER]: { channel_id: 6, upstream_model: MODEL } },
            pending_upstream_map: { added: { channel_id: 13, upstream_model: MODEL } },
        });
        expect(plan.prices).toEqual([]);
    });

    it('discovers a new group as disabled until its billing unit is configured', () => {
        const plan = buildNewApiSyncPlan(state({ prices: [livePrice()] }), withExternal(), NOW);
        expect(plan.blocked).toBeNull();
        expect(plan.groups).toHaveLength(1);
        expect(plan.groups[0].next).toMatchObject({
            enabled: false,
            is_default: false,
            billing_unit: null,
            newapi_channel_ids: [13],
        });
        expect(plan.groups[0].next.key).toMatch(/^[a-z0-9-]+$/);
        expect(plan.models.find((change) => change.next.slug === 'claude-new')).toBeUndefined();
        expect(plan.prices).toEqual([]);

        const configuredGroup = { ...plan.groups[0].next, enabled: true, billing_unit: 'token' as const };
        const afterConfiguration = buildNewApiSyncPlan(
            state({ groups: [group(), configuredGroup], prices: [livePrice()] }),
            withExternal(),
            NOW,
        );
        const created = afterConfiguration.models.find((change) => change.next.slug === 'claude-new');
        expect(created?.item.change).toBe('create');
        expect(created?.next).toMatchObject({
            enabled: true,
            upstream_map: { [configuredGroup.key]: { channel_id: 13, upstream_model: 'claude-new' } },
        });
        expect(afterConfiguration.prices.map((change) => change.slug)).toEqual(['claude-new']);
    });

    it('does not create a tier for a group without a GroupRatio', () => {
        const plan = buildNewApiSyncPlan(state({ prices: [livePrice()] }), withExternal({ ratio: false }), NOW);
        expect(plan.groups).toEqual([]);
        expect(plan.models).toEqual([]);
        expect(plan.warnings.join(' ')).toContain('没有设置分组倍率');
    });

    it('creates separate ASCII keys for different Chinese group names without renaming the legacy key', () => {
        const plan = buildNewApiSyncPlan(
            state({ prices: [livePrice()] }),
            withExternal({ groups: { 外接一: '外接一', 外接二: '外接二' } }),
            NOW,
        );
        const keys = plan.groups.map((change) => change.next.key);
        expect(keys).toHaveLength(2);
        expect(new Set(keys).size).toBe(2);
        expect(keys.every((key) => /^[a-z0-9-]+$/.test(key))).toBe(true);
        expect(plan.groups.every((change) => change.current === null)).toBe(true);
        expect(plan.blocked).toBeNull();
    });

    it('publishes an unpublished model once a channel sells it and the price is ready', () => {
        const plan = buildNewApiSyncPlan(state({ models: [model({ enabled: false })] }), source(), NOW);
        expect(plan.models[0].item.change).toBe('publish');
        expect(plan.models[0].next.enabled).toBe(true);
        expect(plan.prices).toHaveLength(1);
        expect(plan.summary.models_published).toBe(1);
    });

    it('restores an archived model to the management list when republishing it', () => {
        const plan = buildNewApiSyncPlan(state({ models: [model({ enabled: false, archived: true })] }), source(), NOW);
        expect(plan.models[0].next).toMatchObject({ enabled: true, archived: false });
        expect(plan.models[0].item.after).toContain('取消归档，恢复模型管理列表显示');
    });

    it('preserves an archived model when no priced channel can republish it', () => {
        const upstream = source();
        upstream.prices.modelRatio = {};
        const plan = buildNewApiSyncPlan(
            state({ models: [model({ enabled: false, archived: true, upstream_map: {} })] }),
            upstream,
            NOW,
        );
        expect(plan.models).toEqual([]);
        expect(plan.warnings.join(' ')).toContain('未读取到 new-api 价格');
    });

    it('preserves a deliberate archive on an already-enabled model during a channel remap', () => {
        const plan = buildNewApiSyncPlan(
            state({ models: [model({ archived: true })] }),
            source({ channels: [channel({ id: 7 })] }),
            NOW,
        );
        expect(plan.models[0].next).toMatchObject({ enabled: true, archived: true });
        expect(plan.models[0].item.after).not.toContain('取消归档，恢复模型管理列表显示');
    });

    it('does not publish a model whose new-api price is missing', () => {
        const upstream = source();
        upstream.prices.modelRatio = {};
        const plan = buildNewApiSyncPlan(state({ models: [model({ enabled: false })] }), upstream, NOW);
        expect(plan.models).toEqual([]);
        expect(plan.warnings.join(' ')).toContain('未读取到 new-api 价格');
    });

    it('repoints the registry and model mapping when the channel is replaced, keeping custom metadata', () => {
        const input = state({
            groups: [group({ display_name: '运营自定义名称' })],
            models: [model({ display_name: '自定义模型名', vendor: 'custom-vendor' })],
            prices: [livePrice()],
        });
        const before = structuredClone(input);
        const plan = buildNewApiSyncPlan(input, source({ channels: [channel({ id: 14 })] }), NOW);
        expect(plan.groups[0].next).toMatchObject({
            key: TIER,
            display_name: '运营自定义名称',
            newapi_channel_ids: [14],
        });
        expect(plan.models[0].item.change).toBe('update');
        expect(plan.models[0].next).toMatchObject({
            display_name: '自定义模型名',
            vendor: 'custom-vendor',
            enabled: true,
            upstream_map: { [TIER]: { channel_id: 14, upstream_model: MODEL } },
        });
        expect(input).toEqual(before);
    });

    it('repoints unpublished models too, preserving a custom upstream alias', () => {
        const alias = 'claude-legacy-name';
        const upstream = source({ channels: [channel({ id: 14, models: [MODEL, alias] })] });
        upstream.prices.modelRatio = { [MODEL]: 0.5 };
        const plan = buildNewApiSyncPlan(
            state({
                models: [
                    model(),
                    model({
                        id: 'disabled',
                        slug: 'friendly-name',
                        enabled: false,
                        upstream_map: { [TIER]: { channel_id: 6, upstream_model: alias } },
                    }),
                ],
                prices: [livePrice()],
            }),
            upstream,
            NOW,
        );
        expect(plan.models.find((change) => change.next.id === 'disabled')?.next).toMatchObject({
            enabled: false,
            upstream_map: { [TIER]: { channel_id: 14, upstream_model: alias } },
        });
    });

    it('picks the first channel of the tier when several channels sell the model', () => {
        const plan = buildNewApiSyncPlan(
            state({ prices: [livePrice()] }),
            source({ channels: [channel({ id: 13 }), channel({ id: 14 })] }),
            NOW,
        );
        expect(plan.groups[0].next.newapi_channel_ids).toEqual([13, 14]);
        expect(plan.models[0].next.upstream_map[TIER]).toEqual({ channel_id: 13, upstream_model: MODEL });
    });

    it.each(['deleted', 'disabled', 'model-removed'] as const)(
        'unpublishes a model whose channel was %s without deleting it or its price history',
        (failure) => {
            const input = state({ prices: [price()] });
            const before = structuredClone(input);
            const spare = channel({ id: 7, name: 'spare', models: ['other'] });
            const upstream = source({
                channels:
                    failure === 'deleted'
                        ? [spare]
                        : [channel(failure === 'disabled' ? { status: 2 } : { models: [] }), spare],
            });
            const plan = buildNewApiSyncPlan(input, upstream, NOW);
            const unpublished = plan.models.find((change) => change.next.slug === MODEL);
            expect(unpublished?.item.change).toBe('unpublish');
            expect(unpublished?.next.enabled).toBe(false);
            expect(unpublished?.next.upstream_map).toEqual(
                failure === 'model-removed' ? { [TIER]: { channel_id: 6, upstream_model: MODEL } } : {},
            );
            expect(plan.prices).toEqual([]);
            expect(plan.summary.models_unpublished).toBe(1);
            expect(plan.blocked).toBeNull();
            expect(input).toEqual(before);
        },
    );

    it('blocks the sync when the default tier would lose every channel', () => {
        const plan = buildNewApiSyncPlan(state({ prices: [price()] }), source({ channels: [] }), NOW);
        expect(plan.blocked).toContain('默认档次');
    });

    it('disables a non-default tier that lost all channels and drops it from published models', () => {
        const input = state({
            groups: [
                group(),
                group({ id: 'group-2', key: 'side', newapi_group: 'side', newapi_channel_ids: [9], is_default: false }),
            ],
            models: [
                model({
                    upstream_map: {
                        [TIER]: { channel_id: 6, upstream_model: MODEL },
                        side: { channel_id: 9, upstream_model: MODEL },
                    },
                }),
            ],
            prices: [livePrice()],
        });
        const plan = buildNewApiSyncPlan(input, source(), NOW);
        expect(plan.blocked).toBeNull();
        expect(plan.groups.find((change) => change.next.key === 'side')?.next).toMatchObject({
            enabled: false,
            newapi_channel_ids: [],
        });
        expect(plan.models[0].next).toMatchObject({
            enabled: true,
            upstream_map: { [TIER]: { channel_id: 6, upstream_model: MODEL } },
        });
    });

    it('does not guess among multiple source groups for an unregistered channel', () => {
        const upstream = withExternal();
        upstream.channels[1].groups = ['外接', GROUP];
        const plan = buildNewApiSyncPlan(state({ prices: [livePrice()] }), upstream, NOW);
        expect(plan.warnings.join(' ')).toContain('同时属于多个分组');
        expect(plan.groups).toEqual([]);
        expect(plan.models).toEqual([]);
    });

    it('respects an existing unique owner when a channel advertises multiple source groups', () => {
        const upstream = source({
            groups: { [GROUP]: '特惠', extra: '另一个档' },
            channels: [channel({ groups: [GROUP, 'extra'] })],
        });
        upstream.prices.groupRatio = { [GROUP]: 0.2, extra: 1 };
        const plan = buildNewApiSyncPlan(state({ prices: [livePrice()] }), upstream, NOW);
        expect(plan.warnings).toEqual([]);
        expect(plan.items).toEqual([]);
    });

    it('does not touch duplicate Portal owners of one new-api group', () => {
        const input = state({
            groups: [group(), group({ id: 'duplicate', key: 'other', is_default: false, enabled: false })],
        });
        const plan = buildNewApiSyncPlan(input, source(), NOW);
        expect(plan.groups).toEqual([]);
        expect(plan.warnings.join(' ')).toContain('对应多个 Portal 档次');
    });
});

describe('currentSyncPrice', () => {
    it('uses the latest effective price for the exact model and tier, preserving future and other-tier rows', () => {
        const current = price({ id: 'current' });
        const input = state({
            prices: [
                price({ id: 'future', effective_from: '2026-09-12T00:00:00.000Z' }),
                price({ id: 'wrong-model', model_id: 'other' }),
                price({ id: 'wrong-tier', tier: 'other' }),
                price({ id: 'old', effective_from: '2026-09-01T00:00:00.000Z' }),
                current,
            ],
        });
        expect(currentSyncPrice(input, 'model-1', TIER, NOW)).toEqual(current);
    });
});

it('stages six per-call videos and promotes only an isolated SKU with a valid call tariff', () => {
    const name = AIGAS_SEEDANCE_CALL_GROUP;
    const plugin = AIGAS_SEEDANCE_CALL_PLUGIN_KEY;
    const models = [...AIGAS_SEEDANCE_CALL_MODELS];
    const live = source({
        groups: { [name]: name },
        channels: [channel({ groups: [name], models, taskPluginKey: plugin })],
    });
    live.prices.groupRatio = { [name]: 1 };
    const catalog = state({ groups: [group({ newapi_group: name, billing_unit: 'call' })], models: [] });
    const draft = buildNewApiSyncPlan(catalog, live, NOW);
    expect(draft.blocked).toBeNull();
    expect(draft.models).toHaveLength(6);
    catalog.models = draft.models.map(({ next }, index) => {
        expect(next).toMatchObject({
            pricing_draft: true,
            enabled: false,
            modality: 'video',
            vendor: 'bytedance',
            pending_upstream_map: { [TIER]: { channel_id: 6, upstream_model: next.slug } },
        });
        return { ...next, id: 'draft-' + index };
    });
    live.prices.pluginBillingExpr = { [`${plugin}::${models[0]}`]: 'tier("base", u("calls") * 2.5)' };
    const priced = buildNewApiSyncPlan(catalog, live, NOW);
    expect(priced.models.map(({ next }) => next.slug)).toEqual([models[0]]);
    expect(priced.models[0].next).toMatchObject({ enabled: true, pricing_draft: false, pending_upstream_map: {} });
    expect(priced.prices).toMatchObject([
        { slug: models[0], next: { billing_details: { unit: 'cny_per_request', default_price: 2.5 * IMAGE_FX } } },
    ]);
    for (const changed of [
        { ...live, prices: { ...live.prices, groupRatio: { [name]: 1.2 } } },
        { ...live, channels: [{ ...live.channels[0], taskPluginKey: 'aigas-seedance' }] },
        { ...live, channels: [{ ...live.channels[0], conflictsWithSeedanceCall: true }] },
        { ...live, prices: { ...live.prices, pluginBillingExpr: {}, modelPrice: { [models[0]]: 88 } } },
    ])
        expect(buildNewApiSyncPlan(catalog, changed, NOW).prices).toEqual([]);
});
