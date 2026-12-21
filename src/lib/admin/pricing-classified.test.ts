import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import type { AdminPrincipal } from './auth';
import type { SimplePricingView } from './pricing-simple';
import { BASE_FX } from './pricing-simple-core';

const mocks = vi.hoisted(() => ({
    load: vi.fn(),
    catalog: vi.fn(),
    groups: vi.fn(),
    costs: vi.fn(),
    fixed: vi.fn(),
    markup: vi.fn(),
    upsert: vi.fn(),
    remove: vi.fn(),
    markupUpsert: vi.fn(),
    markupRemove: vi.fn(),
    snapshot: vi.fn(),
    publish: vi.fn(),
    options: vi.fn(),
    call: vi.fn(),
    saveCall: vi.fn(),
    promote: vi.fn(),
    audit: vi.fn(),
    history: vi.fn(),
    future: vi.fn(),
    audio: vi.fn(),
    saveAudio: vi.fn(),
    wan: vi.fn(),
    saveWan: vi.fn(),
    model: vi.fn(),
    sd: vi.fn(),
    saveSd: vi.fn(),
    video: vi.fn(),
    purchase: vi.fn(),
    tier: vi.fn(),
    lock: vi.fn(),
}));
vi.mock('@/lib/db', () => {
    const db = {
        catalogModel: { findMany: mocks.catalog },
        channelGroup: { findMany: mocks.groups },
        platformMediaPricingRule: { findMany: mocks.fixed, upsert: mocks.upsert, deleteMany: mocks.remove },
        platformMediaPricingGroupRule: {
            findMany: mocks.markup,
            upsert: mocks.markupUpsert,
            deleteMany: mocks.markupRemove,
        },
        catalogPrice: { create: mocks.snapshot, findFirst: mocks.future },
        adminAuditLog: { create: mocks.audit, findFirst: mocks.history },
        $queryRaw: async () => [{ locked: 1 }],
    };
    return { prisma: { ...db, $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(db) } };
});
vi.mock('./pricing-simple', () => ({
    loadSimplePricing: mocks.load,
    saveDirectVideoPrices: mocks.video,
    saveModel: mocks.model,
    savePurchaseRate: mocks.purchase,
    saveTier: mocks.tier,
}));
vi.mock('./pricing-cost-store', () => ({
    listCostRules: mocks.costs,
    costMapping: (model: { route: { channel_id: number; upstream_model: string } }) => model.route,
}));
vi.mock('./pricing-publish-lock', async (importActual) => ({
    ...(await importActual<typeof import('./pricing-publish-lock')>()),
    assertPricingCatalogWritable: mocks.lock,
}));
vi.mock('@/lib/partner/platform-media-publication', () => ({
    withPlatformMediaPartnerReprice: mocks.publish,
}));
vi.mock('@/lib/newapi/client', () => ({ getPricingPublishOptions: mocks.options }));
vi.mock('./newapi-sync', () => ({ promotePendingCatalogModels: mocks.promote }));
vi.mock('./aigas-seedance-call-retail', () => ({
    loadAigasSeedanceCallRetail: mocks.call,
    saveAigasSeedanceCallRetail: mocks.saveCall,
}));
vi.mock('./audio-call-retail', () => ({ loadAudioCallRetail: mocks.audio, saveAudioCallRetail: mocks.saveAudio }));
vi.mock('./sd-special-pricing', () => ({ loadSdSpecialPrices: mocks.sd, saveSdSpecialPrices: mocks.saveSd }));
vi.mock('./sd-special-retail', async (importActual) => ({
    ...(await importActual<typeof import('./sd-special-retail')>()),
    loadWanRetail: mocks.wan,
    saveWanRetail: mocks.saveWan,
}));

import { loadClassifiedPricing, saveClassifiedPricing } from './pricing-classified';

const admin: AdminPrincipal = { role: 'superadmin', tenant_id: null, user: null, viaBreakGlass: false };
const context = { admin, ip: null, userAgent: null };
const names = ['wan3.0-480p-官方版', 'wan3.0-720p-官方版'];
const group = {
    id: 'group',
    key: 'wan',
    display_name: 'Wan 3.0',
    newapi_group: 'Wan 3.0',
    ratio: 1,
    purchase_rate: null,
    active_keys: 0,
    customer_overrides: 0,
    model_count: 2,
    sale_rules_managed: false,
};
let fixed: Array<Record<string, unknown>>;
let markups: Array<Record<string, unknown>>;
let retail: Map<string, number>;
let view: SimplePricingView;
beforeEach(() => {
    vi.resetAllMocks();
    fixed = [];
    markups = [];
    retail = new Map(names.map((name, index) => [name, index ? 0.432 : 0.24]));
    view = {
        units: { base_fx: 1, ratio_unit: 2, quota_per_usd: 500000 },
        tiers: [group],
        models: [],
        upstream_models: names.map((name, index) => ({
            name,
            base: null,
            error: null,
            state: 'formula',
            notes: [],
            locked_completion: null,
            used_by: [{ model_id: `id-${index}`, slug: name, display_name: name, modality: 'video', tier: group.key }],
        })),
    };
    mocks.load.mockResolvedValue(view);
    mocks.catalog.mockResolvedValue(
        names.map((name, index) => ({
            id: `id-${index}`,
            display_name: name,
            modality: 'video',
            route: { channel_id: 28, upstream_model: name },
        })),
    );
    mocks.groups.mockResolvedValue([]);
    mocks.costs.mockResolvedValue([]);
    mocks.options.mockResolvedValue({});
    mocks.sd.mockResolvedValue([]);
    mocks.fixed.mockImplementation(async () => fixed);
    mocks.markup.mockImplementation(async () => markups);
    mocks.wan.mockImplementation(async (_group, skus: string[]) =>
        skus.map((sku) => ({
            sku,
            ready: true,
            version: `v-${retail.get(sku)}`,
            price_cny_per_second: retail.get(sku),
            channel_id: 28,
        })),
    );
    mocks.saveWan.mockImplementation(
        async (_group, edits: Array<{ sku: string; expected_version: string; price_cny_per_second: number }>) =>
            edits.map((edit) => {
                expect(edit.expected_version).toBe(`v-${retail.get(edit.sku)}`);
                retail.set(edit.sku, edit.price_cny_per_second);
                return { ready: true, channel_id: 28, price_cny_per_second: edit.price_cny_per_second };
            }),
    );
    mocks.publish.mockImplementation(async (_keys: string[], work: () => Promise<unknown>) => work());
    mocks.upsert.mockImplementation(async ({ create }) => {
        fixed = fixed.filter((rule) => rule.model_id !== create.model_id || rule.condition !== create.condition);
        fixed.push({
            ...create,
            purchase_fixed_cny:
                create.purchase_fixed_cny === null ? null : new Prisma.Decimal(create.purchase_fixed_cny),
            retail_fixed_cny: create.retail_fixed_cny === null ? null : new Prisma.Decimal(create.retail_fixed_cny),
            updated_at: new Date('2026-12-11T00:00:00Z'),
        });
    });
    mocks.remove.mockImplementation(async ({ where }) => {
        fixed = fixed.filter((rule) => rule.model_id !== where.model_id || rule.condition !== where.condition);
    });
    mocks.markupUpsert.mockImplementation(async ({ create }) => {
        markups = [create];
    });
    mocks.markupRemove.mockImplementation(async () => {
        markups = [];
    });
});

function audioFixture() {
    const name = 'seed-audio-1.5';
    const model = { id: 'audio', slug: name, display_name: name, vendor: 'test', modality: 'audio' };
    mocks.catalog.mockResolvedValue([{ ...model, route: { channel_id: 8, upstream_model: name } }]);
    view.upstream_models = [
        {
            ...view.upstream_models[0],
            name,
            read_only: true,
            read_only_kind: 'plugin',
            used_by: [{ ...model, model_id: model.id, tier: group.key }],
        },
    ];
    view.models = [
        {
            ...model,
            cells: [
                {
                    tier: group.key,
                    upstream_model: name,
                    status: 'missing',
                    catalog: null,
                    diffs: [],
                    expected: {
                        input_cny_per_1m: null,
                        output_cny_per_1m: null,
                        per_image_cny: null,
                        billing_details: {
                            version: 1,
                            mode: 'media',
                            unit: 'cny_per_request',
                            default_price: 2.4,
                            resolution_prices: {},
                        },
                    },
                },
            ],
        },
    ];
}

it('records procurement for verified per-request audio while keeping the plugin retail price read-only', async () => {
    audioFixture();
    const [row] = (await loadClassifiedPricing(admin)).groups[0].rows;
    expect(row).toMatchObject({ unit: 'call', retail: 2.4, can_edit_purchase: true, can_edit_retail: false });
    const saved = await saveClassifiedPricing(context, {
        edits: [{ id: row.id, expected_state: row.expected_state, purchase: 2 }],
    });
    expect(saved.groups[0].rows[0].purchase).toBe(2);
    expect(mocks.model).not.toHaveBeenCalled();
    view.models[0].cells[0].expected = null;
    expect((await loadClassifiedPricing(admin)).groups.flatMap((item) => item.rows)).toHaveLength(0);
});

it('publishes a verified per-call price through partner gates and snapshots it independently of cost', async () => {
    audioFixture();
    mocks.groups.mockResolvedValue([
        { ...group, billing_unit: 'call', partner_call_base_cny: new Prisma.Decimal(1.8) },
    ]);
    mocks.audio.mockResolvedValue({ price: 2.4, version: 'v1' });
    const [entry] = (await loadClassifiedPricing(admin)).groups;
    const [row] = entry.rows;
    expect(row.can_edit_retail).toBe(true);
    expect(entry.can_edit_markup).toBe(true);
    const result = await saveClassifiedPricing(context, {
        edits: [{ id: row.id, expected_state: row.expected_state, retail: 2.5 }],
    });
    expect(result.errors).toBeUndefined();
    expect(mocks.publish).toHaveBeenCalledWith([group.key], expect.any(Function));
    expect(mocks.saveAudio).toHaveBeenCalledExactlyOnceWith(group.newapi_group, 8, 'v1', 2.5);
    expect(mocks.snapshot).toHaveBeenCalledWith({
        data: expect.objectContaining({
            billing_details: expect.objectContaining({ unit: 'cny_per_request', default_price: 2.5 }),
        }),
    });
    expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
            create: expect.objectContaining({ unit: 'call', purchase_fixed_cny: null, retail_fixed_cny: 2.5 }),
        }),
    );
    expect(mocks.model).not.toHaveBeenCalled();
    mocks.audio.mockResolvedValue({ price: 2.41, version: 'v2' });
    expect((await loadClassifiedPricing(admin)).groups[0].rows[0].can_edit_retail).toBe(false);
});

describe('classified platform second prices', () => {
    it('keeps a fixed 30 through cost and markup changes until explicitly reset', async () => {
        let [current] = (await loadClassifiedPricing(admin)).groups;
        const setMarkup = (percent: number) => [
            { id: current.id, expected_state: current.expected_state, markup_percent: percent },
        ];
        const changeCosts = (purchase: number) =>
            current.rows.map(({ id, expected_state }) => ({ id, expected_state, purchase }));
        const setFixed = (retail: number | null) => ({
            id: current.rows[1].id,
            expected_state: current.rows[1].expected_state,
            retail,
        });
        const save = async (input: Parameters<typeof saveClassifiedPricing>[1]) => {
            const result = await saveClassifiedPricing(context, input);
            expect(result.errors).toBeUndefined();
            current = result.groups[0];
            return current.rows.map((row) => row.retail);
        };
        expect(await save({ groups: setMarkup(15), edits: changeCosts(10) })).toEqual([11.5, 11.5]);
        expect(await save({ edits: [setFixed(30)] })).toEqual([11.5, 30]);
        expect(await save({ edits: changeCosts(20) })).toEqual([23, 30]);
        expect(await save({ groups: setMarkup(20) })).toEqual([24, 30]);
        expect(await save({ edits: [setFixed(null)] })).toEqual([24, 24]);
    });

    it('exposes all Wan rows including missing procurement without generating writes', async () => {
        const [group] = (await loadClassifiedPricing(admin)).groups;
        expect(group).toMatchObject({ category: 'second', can_edit_markup: true, markup_percent: null });
        expect(group.rows.map((row) => [row.purchase, row.retail])).toEqual([
            [null, 0.24],
            [null, 0.432],
        ]);
        expect(mocks.upsert).not.toHaveBeenCalled();
        expect(mocks.saveWan).not.toHaveBeenCalled();
    });

    it('saves procurement alone independently from the live retail formula', async () => {
        const [group] = (await loadClassifiedPricing(admin)).groups;
        const row = group.rows[0];
        const result = await saveClassifiedPricing(context, {
            edits: [{ id: row.id, expected_state: row.expected_state, purchase: 0.2 }],
        });
        expect(result.groups[0].rows[0]).toMatchObject({
            purchase: 0.2,
            retail: 0.24,
            purchase_source: 'manual',
            retail_source: 'live',
        });
        expect(mocks.saveWan).not.toHaveBeenCalled();
    });

    it('preserves rule ownership when the live price drifts and reapplies the same stored value', async () => {
        let [group] = (await loadClassifiedPricing(admin)).groups;
        let result = await saveClassifiedPricing(context, {
            groups: [{ id: group.id, expected_state: group.expected_state, markup_percent: 15 }],
            edits: group.rows.map((row) => ({ id: row.id, expected_state: row.expected_state, purchase: 0.2 })),
        });
        expect(result.errors).toBeUndefined();
        retail.set(names[0], 0.24);
        [group] = (await loadClassifiedPricing(admin)).groups;
        expect(group.rows[0]).toMatchObject({
            retail: 0.24,
            retail_source: 'markup',
            retail_drift: true,
            intended_retail: 0.23,
        });
        result = await saveClassifiedPricing(context, {
            groups: [{ id: group.id, expected_state: group.expected_state, markup_percent: 15 }],
        });
        expect(result.groups[0].rows[0]).toMatchObject({ retail: 0.23, retail_source: 'markup' });
        expect(result.groups[0].rows[0].retail_drift).toBeUndefined();
    });

    it('saves a persisted markup based on all edited costs and honors manual overrides on later edits', async () => {
        let [group] = (await loadClassifiedPricing(admin)).groups;
        let result = await saveClassifiedPricing(context, {
            groups: [{ id: group.id, expected_state: group.expected_state, markup_percent: 15 }],
            edits: group.rows.map((row, i) => ({
                id: row.id,
                expected_state: row.expected_state,
                purchase: i ? 0.36 : 0.2,
            })),
        });
        expect(result.errors).toBeUndefined();
        group = result.groups[0];
        expect(group.markup_percent).toBe(15);
        expect(group.rows.map((row) => [row.purchase, row.retail, row.retail_source])).toEqual([
            [0.2, 0.23, 'markup'],
            [0.36, 0.414, 'markup'],
        ]);
        result = await saveClassifiedPricing(context, {
            edits: [{ id: group.rows[1].id, expected_state: group.rows[1].expected_state, retail: 0.5 }],
        });
        group = result.groups[0];
        result = await saveClassifiedPricing(context, {
            groups: [{ id: group.id, expected_state: group.expected_state, markup_percent: 20 }],
        });
        group = result.groups[0];
        expect(group.rows.map((row) => row.retail)).toEqual([0.24, 0.5]);
        result = await saveClassifiedPricing(context, {
            edits: [{ id: group.rows[1].id, expected_state: group.rows[1].expected_state, retail: null }],
        });
        group = result.groups[0];
        expect(group.rows[1]).toMatchObject({ retail: 0.432, retail_source: 'markup' });
        result = await saveClassifiedPricing(context, {
            edits: [{ id: group.rows[0].id, expected_state: group.rows[0].expected_state, purchase: 0.25 }],
        });
        expect(result.groups[0].rows[0]).toMatchObject({ purchase: 0.25, retail: 0.3 });
    });

    it('rejects group markup when any inheriting row has no verified cost', async () => {
        const [group] = (await loadClassifiedPricing(admin)).groups;
        await expect(
            saveClassifiedPricing(context, {
                groups: [{ id: group.id, expected_state: group.expected_state, markup_percent: 15 }],
            }),
        ).rejects.toMatchObject({ code: 'pricing_cost_missing' });
        expect(mocks.saveWan).not.toHaveBeenCalled();
        expect(mocks.markupUpsert).not.toHaveBeenCalled();
    });

    it('rejects stale price states and retains explicit errors on partial publication', async () => {
        const [group] = (await loadClassifiedPricing(admin)).groups;
        await expect(
            saveClassifiedPricing(context, { edits: [{ id: group.rows[0].id, expected_state: 'stale', retail: 0.3 }] }),
        ).rejects.toMatchObject({ code: 'pricing_stale' });
        mocks.saveWan.mockRejectedValueOnce(new Error('sync rejected'));
        const result = await saveClassifiedPricing(context, {
            groups: [{ id: group.id, expected_state: group.expected_state, markup_percent: 15 }],
            edits: group.rows.map((row) => ({ id: row.id, expected_state: row.expected_state, purchase: 0.2 })),
        });
        expect(result.errors?.map((error) => error.id)).toEqual([group.rows[0].id, group.id]);
        expect(result.groups[0].markup_percent).toBeNull();
        expect(result.groups[0].rows[0].purchase).toBeNull();
        expect(result.groups[0].rows[1].purchase).toBe(0.2);
    });
});

describe('per-image billing from unified pricing', () => {
    const images = ['gpt-image-2', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst'];
    beforeEach(() => {
        view.tiers = [{ ...group, ratio: 1 / BASE_FX }];
        view.upstream_models = images.map((name) => ({
            name,
            base: null,
            error: null,
            state: `version-${name}`,
            notes: [],
            locked_completion: null,
            used_by: [{ model_id: name, slug: name, display_name: name, modality: 'image', tier: group.key }],
        }));
        mocks.catalog.mockResolvedValue(
            images.map((name) => ({
                id: name,
                display_name: name,
                modality: 'image',
                route: { channel_id: 29, upstream_model: name },
            })),
        );
        mocks.options.mockResolvedValue({
            'billing_setting.billing_mode': Object.fromEntries(images.map((name) => [name, 'tiered_expr'])),
            'billing_setting.billing_expr': Object.fromEntries(
                images.map((name) => [name, 'tier("standard", p * 5 + cr * 1.25 + img * 8 + img_cr * 2 + c * 30)']),
            ),
        });
        mocks.model.mockImplementation(async (context, name, base) => {
            await context.imagePurchaseOverrides.persist({
                platformMediaPricingRule: { upsert: mocks.upsert, deleteMany: mocks.remove },
            });
            view.upstream_models.find((source) => source.name === name)!.base = base;
        });
    });

    async function imageGroup() {
        return (await loadClassifiedPricing(admin)).groups.find((item) => item.category === 'image')!;
    }

    it('switches only the selected model and keeps a fixed 2K price when applying a new group percentage', async () => {
        const current = await imageGroup();
        expect(current.rows).toHaveLength(12);
        expect(current.rows.every((row) => row.pending_image_conversion && row.retail === null)).toBe(true);
        const [whole, ...specs] = current.rows.slice(0, 4);
        const result = await saveClassifiedPricing(context, {
            groups: [{ id: current.id, expected_state: current.expected_state, markup_percent: 15 }],
            edits: [
                { id: whole.id, expected_state: whole.expected_state, convert_to_image: true },
                ...specs.map(({ id, expected_state }, i) => ({
                    id,
                    expected_state,
                    purchase: [0.028, 0.03, 0.04][i],
                    ...(i === 1 && { retail: 0.04 }),
                })),
            ],
        });
        expect(result.errors).toBeUndefined();
        expect(mocks.model).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                imagePurchaseOverrides: expect.objectContaining({
                    tier: group.key,
                    amounts: new Map([
                        ['1k', 0.028],
                        ['2k', 0.03],
                        ['4k', 0.04],
                    ]),
                }),
            }),
            images[0],
            {
                mode: 'image_resolution',
                fallbackResolution: '4K',
                cells: [
                    { resolution: '1K', price: 0.0322 },
                    { resolution: '2K', price: 0.04 },
                    { resolution: '4K', price: 0.046 },
                ],
            },
            `version-${images[0]}`,
        );
        const updated = await imageGroup();
        await saveClassifiedPricing(context, {
            groups: [{ id: updated.id, expected_state: updated.expected_state, markup_percent: 20 }],
        });
        expect(
            (await imageGroup()).rows
                .filter((row) => !row.pending_image_conversion && !row.is_whole_model)
                .map((row) => row.retail),
        ).toEqual([0.0336, 0.04, 0.048]);
        expect(mocks.model.mock.calls.map((call) => call[1])).toEqual([images[0], images[0]]);
    });

    it('keeps the selected model and all three drafts available for a failed conversion retry', async () => {
        const [whole, ...specs] = (await imageGroup()).rows.slice(0, 4);
        mocks.model.mockRejectedValueOnce(new Error('image write failed'));
        const input = {
            edits: [
                { id: whole.id, expected_state: whole.expected_state, convert_to_image: true as const },
                ...specs.map(({ id, expected_state }) => ({ id, expected_state, retail: 0.05 })),
            ],
        };
        const failed = await saveClassifiedPricing(context, input);
        expect(failed.errors?.map(({ id }) => id)).toEqual(input.edits.map(({ id }) => id));
        expect(mocks.upsert).not.toHaveBeenCalled();
        const retry = await saveClassifiedPricing(context, input);
        expect(retry.errors).toBeUndefined();
        expect(mocks.upsert).toHaveBeenCalledTimes(3);
    });

    it('rejects implicit conversion, incomplete prices and an invalid 4K ceiling before writing', async () => {
        const [whole, first, second, last] = (await imageGroup()).rows;
        const select = { id: whole.id, expected_state: whole.expected_state, convert_to_image: true as const };
        const edits = [first, second, last].map(({ id, expected_state }, index) => ({
            id,
            expected_state,
            retail: [0.05, 0.06, 0.04][index],
        }));
        await expect(saveClassifiedPricing(context, { edits })).rejects.toMatchObject({ code: 'pricing_image_mode' });
        await expect(saveClassifiedPricing(context, { edits: [select, edits[0]] })).rejects.toThrow('2K');
        await expect(saveClassifiedPricing(context, { edits: [select, ...edits] })).rejects.toThrow('4K');
        expect(mocks.publish).not.toHaveBeenCalled();
        expect(mocks.model).not.toHaveBeenCalled();
    });
});

describe('multi-spec price inheritance', () => {
    const name = 'doubao-seedance-flash-261101';
    beforeEach(async () => {
        const base = {
            mode: 'video_token' as const,
            fallback: { resolution: '720p' as const, video_input: 'none' as const },
            cells: [
                { resolution: '480p' as const, video_input: 'none' as const, price: 30 / BASE_FX },
                { resolution: '720p' as const, video_input: 'none' as const, price: 40 / BASE_FX },
            ],
        };
        view.upstream_models = [
            {
                name,
                base,
                error: null,
                state: 'video-v1',
                notes: [],
                locked_completion: null,
                used_by: [{ model_id: 'video', slug: name, display_name: name, modality: 'video', tier: group.key }],
            },
        ];
        mocks.catalog.mockResolvedValue([
            {
                id: 'video',
                display_name: name,
                modality: 'video',
                route: { channel_id: 28, upstream_model: name },
            },
        ]);
        mocks.video.mockImplementation(async (_ctx, _name, _tier, amounts: Record<string, number>) => {
            base.cells = base.cells.map((cell) => {
                const target = amounts[`${cell.resolution}·${cell.video_input}`];
                return target === undefined ? cell : { ...cell, price: target / BASE_FX };
            });
        });
    });

    it('applies specification override, whole-model override and saved group markup in priority order', async () => {
        let [group] = (await loadClassifiedPricing(admin)).groups;
        expect(group.rows.map((row) => [row.condition, row.can_edit_purchase, row.retail])).toEqual([
            ['', false, null],
            ['480p·none', true, 30],
            ['720p·none', true, 40],
        ]);
        let result = await saveClassifiedPricing(context, {
            groups: [{ id: group.id, expected_state: group.expected_state, markup_percent: 10 }],
            edits: [
                { id: group.rows[0].id, expected_state: group.rows[0].expected_state, retail: 50 },
                { id: group.rows[1].id, expected_state: group.rows[1].expected_state, purchase: 10, retail: 60 },
                { id: group.rows[2].id, expected_state: group.rows[2].expected_state, purchase: 20 },
            ],
        });
        group = result.groups[0];
        expect(group.rows.map((row) => [row.retail, row.retail_source])).toEqual([
            [50, 'manual'],
            [60, 'manual'],
            [50, 'model'],
        ]);
        result = await saveClassifiedPricing(context, {
            edits: [{ id: group.rows[1].id, expected_state: group.rows[1].expected_state, retail: null }],
        });
        group = result.groups[0];
        expect(group.rows[1]).toMatchObject({ retail: 50, retail_source: 'model' });
        result = await saveClassifiedPricing(context, {
            edits: [{ id: group.rows[0].id, expected_state: group.rows[0].expected_state, retail: null }],
        });
        expect(result.groups[0].rows.map((row) => [row.retail, row.retail_source])).toEqual([
            [null, 'live'],
            [11, 'markup'],
            [22, 'markup'],
        ]);
    });
});

describe('SD特惠-按次', () => {
    const sku = 'sd-2.5-480-fixed';
    const name = 'SD特惠-按次';
    function setup(pending: boolean) {
        audioFixture();
        const video = { id: 'video', slug: sku, display_name: sku, vendor: 'bytedance', modality: 'video' };
        const tier = { ...group, newapi_group: name, display_name: name, model_count: 1 };
        view.tiers = [tier];
        view.upstream_models[0] = {
            ...view.upstream_models[0],
            name: sku,
            used_by: [{ ...video, model_id: video.id, tier: tier.key }],
        };
        const cell = view.models[0].cells[0];
        view.models = [
            {
                ...video,
                cells: [
                    {
                        ...cell,
                        upstream_model: sku,
                        pending,
                        expected: pending ? null : cell.expected,
                        ...(pending && { status: 'invalid', issue: 'formula' }),
                    },
                ],
            },
        ];
        mocks.catalog.mockResolvedValue([{ ...video, route: { channel_id: 8, upstream_model: sku } }]);
        mocks.groups.mockResolvedValue([{ ...tier, billing_unit: 'call', newapi_channel_ids: [8] }]);
        mocks.call.mockResolvedValue([{ sku, channel_id: 8, ready: true, price: pending ? null : 2.4, version: 'v1' }]);
        mocks.audit.mockResolvedValue({ id: 'intent-1' });
        mocks.saveCall.mockImplementation(async (_group, _sku, _version, price, record) => {
            await record();
            return { row: { channel_id: 8, price, version: 'v2' }, source: { verified: true } };
        });
        mocks.promote.mockResolvedValue(1);
    }
    async function edit() {
        const [row] = (await loadClassifiedPricing(admin)).groups[0].rows;
        return saveClassifiedPricing(context, {
            edits: [{ id: row.id, expected_state: row.expected_state, retail: 2.5, purchase: 1.2 }],
        });
    }
    it('does not interpret unavailable channels as a draft ready for its first price', async () => {
        setup(true);
        view.models[0].cells[0].issue = 'channel_unavailable';
        expect((await loadClassifiedPricing(admin)).groups[0].rows[0].can_edit_retail).toBe(false);
        expect(mocks.saveCall).not.toHaveBeenCalled();
    });
    it.each([true, false])(
        'saves an isolated fixed call price and snapshots only once, pending=%s',
        async (pending) => {
            setup(pending);
            const [entry] = (await loadClassifiedPricing(admin)).groups;
            expect(entry.category).toBe('call');
            expect(entry.rows[0]).toMatchObject({ unit: 'call', can_edit_retail: true, retail: pending ? null : 2.4 });
            expect((await edit()).errors).toBeUndefined();
            expect(mocks.saveCall).toHaveBeenCalledExactlyOnceWith(name, sku, 'v1', 2.5, expect.any(Function));
            expect(mocks.audit.mock.calls.map(([args]) => args.data.action)).toEqual([
                'seedance_call_price_intent',
                'seedance_call_price_confirmed',
            ]);
            expect(mocks.promote).toHaveBeenCalledTimes(pending ? 1 : 0);
            expect(mocks.snapshot).toHaveBeenCalledTimes(pending ? 0 : 1);
            if (pending) {
                const match = mocks.promote.mock.calls[0][4];
                expect(match({ tier: group.key, upstream_model: sku })).toBe(true);
                expect(match({ tier: group.key, upstream_model: 'another' })).toBe(false);
            }
            expect(mocks.upsert.mock.calls[0][0].create).toMatchObject({
                unit: 'call',
                retail_fixed_cny: 2.5,
                purchase_fixed_cny: 1.2,
            });
            expect(mocks.model).not.toHaveBeenCalled();
            expect(mocks.saveAudio).not.toHaveBeenCalled();
        },
    );
    it('prevents blind replays and protects future prices', async () => {
        setup(false);
        mocks.history.mockResolvedValueOnce({ id: 'past-intent' }).mockResolvedValueOnce(null);
        expect((await edit()).errors?.[0].message).toContain('未确认');
        mocks.future.mockResolvedValueOnce({ id: 'future' });
        expect((await edit()).errors?.[0].message).toContain('未来生效');
        expect(mocks.saveCall).not.toHaveBeenCalled();
    });
    it('leaves the intent open if the pending promotion fails', async () => {
        setup(true);
        mocks.promote.mockResolvedValueOnce(0);
        expect((await edit()).errors?.[0].message).toContain('未确认');
        expect(mocks.audit).toHaveBeenCalledOnce();
        expect(mocks.upsert).not.toHaveBeenCalled();
    });
    it('keeps the row read-only for drift, ambiguous mapping, and missing verification', async () => {
        setup(false);
        for (const changed of [{ price: 2.6 }, { channel_id: 4 }, { ready: false }]) {
            mocks.call.mockResolvedValueOnce([
                { sku, channel_id: 8, ready: true, price: 2.4, version: 'v1', ...changed },
            ]);
            expect((await loadClassifiedPricing(admin)).groups[0].rows[0].can_edit_retail).toBe(false);
        }
        view.tiers[0].ratio = 1.2;
        expect((await loadClassifiedPricing(admin)).groups[0].rows[0].can_edit_retail).toBe(false);
    });
});
