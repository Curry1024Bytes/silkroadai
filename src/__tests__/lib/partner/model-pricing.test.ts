import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    groups: vi.fn(),
    models: vi.fn(),
    prices: vi.fn(),
    upsert: vi.fn(),
    groupDefaults: vi.fn(),
    groupUpsert: vi.fn(),
    groupDelete: vi.fn(),
    modelDelete: vi.fn(),
    options: vi.fn(),
    resync: vi.fn(),
    live: vi.fn(),
    channels: vi.fn(),
    tenant: vi.fn(),
}));

vi.mock('@/lib/db', () => {
    const db = {
        channelGroup: { findMany: mocks.groups },
        catalogModel: { findMany: mocks.models },
        customerOfficialReference: { findMany: async () => [] },
        pricingCostRule: { findMany: async () => [] },
        partnerModelPrice: { findMany: mocks.prices, upsert: mocks.upsert, deleteMany: mocks.modelDelete },
        partnerModelGroupDefault: {
            findMany: mocks.groupDefaults,
            upsert: mocks.groupUpsert,
            deleteMany: mocks.groupDelete,
        },
        partnerRequest: { findFirst: async () => null },
        tenant: { update: async () => undefined, findUnique: mocks.tenant },
    };
    return { prisma: { ...db, $transaction: (work: (tx: typeof db) => Promise<unknown>) => work(db) } };
});
vi.mock('@/lib/admin/pricing-publish-lock', () => ({
    assertPricingCatalogWritable: async () => undefined,
    PricingPublishError: class extends Error {},
}));
vi.mock('@/lib/newapi/client', () => ({
    getPricingPublishOptions: mocks.options,
    getSaleRuleOptions: mocks.live,
    listChannelsForCatalogSync: mocks.channels,
}));
vi.mock('@/lib/newapi/quota-units', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/newapi/quota-units')>()),
    USD_TO_CNY_RATE: 1,
}));
vi.mock('@/lib/partner/pricing-sync', () => ({ resyncPartnerPricing: mocks.resync }));

import {
    loadPartnerNativePriceCells,
    loadPartnerModelQuotes,
    listPartnerModelGroupDefaults,
    listPartnerModelPrices,
    partnerRateEditSchema,
    resolvePartnerModelPrice,
    savePartnerModelPriceChanges,
    savePartnerModelPrices,
} from '@/lib/partner/model-pricing';
import { partnerOwnerUserGroup, partnerUserGroup } from '@/lib/partner/group';

const tenantId = '11111111-2222-3333-4444-555555555555';
const groupKey = 'sd-official';
const model = 'doubao-seedance-flash-261101';
const baseArgs = { tenantId, groupKey, model };
const rows = [
    { group_key: groupKey, model, condition: '', wholesale_ratio: 0.6, retail_ratio: 0.7 },
    { group_key: groupKey, model, condition: '480p·video', wholesale_ratio: null, retail_ratio: 0.8 },
];

beforeEach(() => {
    vi.resetAllMocks();
    mocks.groups.mockResolvedValue([{ key: groupKey, newapi_group: 'SD官转', newapi_channel_ids: [13] }]);
    mocks.models.mockResolvedValue([
        {
            id: 'flash-id',
            slug: model,
            display_name: 'Flash',
            upstream_map: { [groupKey]: { upstream_model: model, channel_id: 13 } },
        },
    ]);
    const formula = [
        'u("resolution") == "480p" && u("video_input") == "none" ? tier("480p·none", u("tokens") * 39.1 / 1000000)',
        'u("resolution") == "480p" && u("video_input") == "video" ? tier("480p·video", u("tokens") * 23.8 / 1000000)',
        'u("resolution") == "720p" && u("video_input") == "none" ? tier("720p·none", u("tokens") * 33.12 / 1000000)',
        'tier("720p·video", u("tokens") * 20.16 / 1000000)',
    ].join(' : ');
    mocks.options.mockResolvedValue({
        GroupRatio: JSON.stringify({ SD官转: 1 }),
        'billing_setting.billing_mode': JSON.stringify({ [model]: 'tiered_expr' }),
        'billing_setting.billing_expr': JSON.stringify({ [model]: formula }),
    });
    mocks.prices.mockResolvedValue(rows);
    mocks.groupDefaults.mockResolvedValue([]);
});

afterEach(() => vi.unstubAllEnvs());

describe('partner video prices', () => {
    it('inherits each side independently and prices Flash against the official condition', async () => {
        const noVideo = await resolvePartnerModelPrice({ ...baseArgs, resolution: '480p', hasVideo: false });
        expect(noVideo).toMatchObject({
            condition: '480p·none',
            officialRateCny: 46,
            nativeBaseRateCny: 39.1,
            wholesaleRatio: 0.6,
            retailRatio: 0.7,
            nativeRetailGroupRatio: 0.82352941,
        });
        expect(noVideo!.nativeBaseRateCny! * noVideo!.nativeRetailGroupRatio).toBeCloseTo(32.2, 6);
        const withVideo = await resolvePartnerModelPrice({ ...baseArgs, resolution: '480p', hasVideo: true });
        expect(withVideo).toMatchObject({
            condition: '480p·video',
            officialRateCny: 28,
            nativeBaseRateCny: 23.8,
            wholesaleRatio: 0.6,
            retailRatio: 0.8,
            nativeRetailGroupRatio: 0.94117647,
        });
        expect(withVideo!.nativeBaseRateCny! * withVideo!.nativeRetailGroupRatio).toBeCloseTo(22.4, 6);
        const owner = await resolvePartnerModelPrice({
            ...baseArgs,
            resolution: '480p',
            hasVideo: true,
            forOwner: true,
        });
        expect(owner).toMatchObject({ wholesaleRatio: 0.6, retailRatio: 0.6, nativeRetailGroupRatio: 0.70588235 });
        expect(await resolvePartnerModelPrice({ ...baseArgs, resolution: '1080p', hasVideo: false })).toBeNull();
        expect(await loadPartnerNativePriceCells(tenantId)).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ condition: '480p·none', retail: 0.82352941 }),
                expect.objectContaining({ condition: '480p·video', retail: 0.94117647 }),
            ]),
        );
    });

    it('blocks a wholesale increase above the inherited retail price for just one condition', async () => {
        await expect(
            savePartnerModelPrices(tenantId, 'wholesale', [
                { group_key: groupKey, model, condition: '720p·none', ratio: 0.75 },
            ]),
        ).rejects.toMatchObject({ status: 409 });
        expect(mocks.upsert).not.toHaveBeenCalled();
        expect(mocks.resync).not.toHaveBeenCalled();
    });

    it('allows the same wholesale increase where the condition has a higher retail price', async () => {
        await savePartnerModelPrices(tenantId, 'wholesale', [
            { group_key: groupKey, model, condition: '480p·video', ratio: 0.75 },
        ]);
        expect(mocks.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                update: { wholesale_ratio: 0.75, retail_ratio: 0.8, owner_ratio: null },
            }),
        );
        expect(mocks.resync).toHaveBeenCalledWith(tenantId);
    });

    it('uses explicit self-use rates independently of wholesale and customer retail', async () => {
        mocks.prices.mockResolvedValue([
            { ...rows[0], owner_ratio: 0.5 },
            { ...rows[1], owner_ratio: 0.9 },
        ]);
        const ownerWithVideo = await resolvePartnerModelPrice({
            ...baseArgs,
            resolution: '480p',
            hasVideo: true,
            forOwner: true,
        });
        expect(ownerWithVideo).toMatchObject({ wholesaleRatio: 0.9, retailRatio: 0.9 });
        expect(
            await resolvePartnerModelPrice({
                ...baseArgs,
                resolution: '480p',
                hasVideo: false,
                forOwner: true,
            }),
        ).toMatchObject({ wholesaleRatio: 0.5, retailRatio: 0.5 });
        expect(
            await resolvePartnerModelPrice({
                ...baseArgs,
                resolution: '480p',
                hasVideo: true,
            }),
        ).toMatchObject({ wholesaleRatio: 0.6, retailRatio: 0.8 });
        expect(await loadPartnerNativePriceCells(tenantId)).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ condition: '480p·video', owner: 1.05882353, retail: 0.94117647 }),
            ]),
        );
    });

    it('quotes a self-use-only condition and does not quote it for customers', async () => {
        mocks.prices.mockResolvedValue([{ ...rows[1], wholesale_ratio: null, retail_ratio: null, owner_ratio: 0.87 }]);
        expect(
            await resolvePartnerModelPrice({
                ...baseArgs,
                resolution: '480p',
                hasVideo: true,
                forOwner: true,
            }),
        ).toMatchObject({ wholesaleRatio: 0.87, retailRatio: 0.87 });
        expect(
            await resolvePartnerModelPrice({
                ...baseArgs,
                resolution: '480p',
                hasVideo: true,
            }),
        ).toBeNull();
    });

    it('saves wholesale and self-use edits on the same condition in one upsert', async () => {
        const edit = { group_key: groupKey, model, condition: '480p·video' };
        await savePartnerModelPriceChanges(tenantId, {
            wholesale: [{ ...edit, ratio: 0.75 }],
            owner: [{ ...edit, ratio: 0.9 }],
        });
        expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                update: { wholesale_ratio: 0.75, retail_ratio: 0.8, owner_ratio: 0.9 },
            }),
        );
        expect(mocks.resync).toHaveBeenCalledExactlyOnceWith(tenantId);
    });
});

describe('partner SD特惠 fixed-second prices', () => {
    const tier = 'sd-cheap';
    const sku = 'sd-2.5-1080P-novideo';
    const modelIdentity = { group_key: tier, model: sku, condition: '' };
    const billingGroup = 'pp-sd25-1080-none';
    const sourceChannel = {
        id: 21,
        status: 1,
        type: 65,
        group: 'SD特惠',
        models: sku,
        base_url: 'https://aigas.example.test',
        model_mapping: '{}',
        setting: '{"task_plugin_key":"aigas-seedance"}',
    };
    const billingChannel = {
        ...sourceChannel,
        id: 98,
        group: billingGroup,
        setting: '{"task_plugin_key":"llmroute_partner_aigas"}',
    };
    const publicExpression = `aigas-seedance::${sku}`;
    const privateExpression = `llmroute_partner_aigas::${sku}`;

    beforeEach(() => {
        vi.stubEnv('PORTAL_SD_EXPANDED_MODELS_ENABLED', 'false');
        vi.stubEnv('PORTAL_SD_25_1080P_NOVIDEO_ENABLED', 'true');
        vi.stubEnv(
            'PARTNER_NATIVE_BILLING_ROUTES',
            JSON.stringify([{ groupKey: tier, model: sku, condition: '', billingGroup, channelIds: [98] }]),
        );
        mocks.groups.mockResolvedValue([
            { key: tier, newapi_group: 'SD特惠', display_name: 'SD特惠', newapi_channel_ids: [21, 22] },
        ]);
        mocks.models.mockResolvedValue([
            {
                id: 'aigas-sd25-id',
                slug: sku,
                display_name: sku,
                upstream_map: { [tier]: { upstream_model: sku, channel_id: 21 } },
            },
        ]);
        mocks.options.mockResolvedValue({
            GroupRatio: { SD特惠: 1.6, [billingGroup]: 1 },
            'billing_setting.plugin_billing_expr': {
                [publicExpression]: 'tier("base", u("seconds") * 0.78)',
                [privateExpression]: 'tier("base", u("seconds") * 1)',
            },
        });
        mocks.live.mockResolvedValue({
            GroupRatio: { SD特惠: 1.6, [billingGroup]: 1 },
            UserUsableGroups: { SD特惠: 'SD特惠' },
            GroupGroupRatio: {
                [partnerUserGroup(tenantId)]: { [billingGroup]: 1.5 },
                [partnerOwnerUserGroup(tenantId)]: { [billingGroup]: 1.2 },
            },
            'group_ratio_setting.group_special_usable_group': {
                [partnerUserGroup(tenantId)]: { [`+:${billingGroup}`]: billingGroup },
                [partnerOwnerUserGroup(tenantId)]: { [`+:${billingGroup}`]: billingGroup },
            },
        });
        mocks.channels.mockResolvedValue([sourceChannel, billingChannel]);
        mocks.tenant.mockResolvedValue({ partner_price_sync_pending: false });
        mocks.prices.mockResolvedValue([{ ...modelIdentity, wholesale_ratio: 1.2, retail_ratio: 1.5 }]);
    });

    it('converts direct 元/秒 input with the native SKU expression and stages correct native ratios', async () => {
        const edit = partnerRateEditSchema.parse({ ...modelIdentity, price_cny_per_second: 1.3 });
        await savePartnerModelPrices(tenantId, 'wholesale', [edit]);
        expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ update: { wholesale_ratio: 1.3, retail_ratio: 1.5, owner_ratio: null } }),
        );
        expect(mocks.resync).toHaveBeenCalledWith(tenantId);
        expect(await resolvePartnerModelPrice({ tenantId, groupKey: tier, model: sku })).toMatchObject({
            basis: 'fixed_video_second',
            condition: '',
            nativeBaseRateCny: 1,
            nativeWholesaleGroupRatio: 1.2,
            nativeRetailGroupRatio: 1.5,
            publicGroupRatio: 1.6,
            channelIds: [21],
        });
        expect(await loadPartnerNativePriceCells(tenantId)).toMatchObject([
            { sourceGroup: 'SD特惠', sourceChannelIds: [21], owner: 1.2, retail: 1.5 },
        ]);
    });

    it('publishes matching customer and self-use fixed-second quotes after native route verification', async () => {
        expect(await listPartnerModelPrices(tenantId, 'wholesale')).toMatchObject([
            {
                basis: 'fixed_video_second',
                display_name: 'sd-2.5',
                sd_special_spec: { resolution: '1080p', reference: 'without' },
                base_prices: [{ amount: 1, unit: 'second' }],
                cells: [{ route_ready: true }],
            },
        ]);
        const customer = await loadPartnerModelQuotes(tenantId);
        const self = await loadPartnerModelQuotes(tenantId, { forOwner: true });
        const key = `${sku}\u0000${tier}`;
        expect(customer.prices.get(key)).toMatchObject({
            billing_details: { mode: 'media', unit: 'cny_per_second', default_price: 1.5 },
        });
        expect(self.prices.get(key)).toMatchObject({
            billing_details: { mode: 'media', unit: 'cny_per_second', default_price: 1.2 },
        });
    });

    it('lists active public SKUs and accepts wholesale and retail prices before private provisioning', async () => {
        vi.stubEnv('PARTNER_NATIVE_BILLING_ROUTES', '[]');
        mocks.options.mockResolvedValue({
            GroupRatio: { SD特惠: 1.6 },
            'billing_setting.plugin_billing_expr': { [publicExpression]: 'tier("base", u("seconds") * 0.78)' },
        });
        mocks.prices.mockResolvedValue([]);
        expect(await listPartnerModelPrices(tenantId, 'wholesale')).toMatchObject([
            {
                model: sku,
                basis: 'fixed_video_second',
                sd_special_spec: { resolution: '1080p', reference: 'without' },
                supports_group_default: false,
                cells: [{ condition: '', wholesale_ratio: null, route_ready: false }],
            },
        ]);
        expect(await listPartnerModelPrices(tenantId, 'retail')).toEqual([]);
        await savePartnerModelPrices(tenantId, 'wholesale', [{ ...modelIdentity, price_cny_per_second: 1.2 }]);
        expect(mocks.upsert).toHaveBeenCalledWith(
            expect.objectContaining({ update: { wholesale_ratio: 1.2, retail_ratio: null, owner_ratio: null } }),
        );
        mocks.prices.mockResolvedValue([{ ...modelIdentity, wholesale_ratio: 1.2 }]);
        expect(await listPartnerModelPrices(tenantId, 'retail')).toMatchObject([
            { model: sku, cells: [{ effective_wholesale_ratio: 1.2, route_ready: false }] },
        ]);
        await savePartnerModelPrices(tenantId, 'retail', [{ ...modelIdentity, price_cny_per_second: 1.5 }]);
        expect(mocks.upsert).toHaveBeenLastCalledWith(
            expect.objectContaining({ update: { wholesale_ratio: 1.2, retail_ratio: 1.5, owner_ratio: null } }),
        );
        mocks.prices.mockResolvedValue([{ ...modelIdentity, wholesale_ratio: 1.2, retail_ratio: 1.5 }]);
        expect(await loadPartnerNativePriceCells(tenantId)).toEqual([]);
        expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
        expect(await resolvePartnerModelPrice({ tenantId, groupKey: tier, model: sku })).toBeNull();

        mocks.options.mockResolvedValue({
            GroupRatio: { SD特惠: 1.6 },
            'billing_setting.plugin_billing_expr': {
                [publicExpression]: 'tier("base", u("seconds") * 0.78)',
                [privateExpression]: 'tier("base", u("seconds") * 1)',
            },
        });
        expect(await loadPartnerNativePriceCells(tenantId)).toEqual([]);
        expect(await resolvePartnerModelPrice({ tenantId, groupKey: tier, model: sku })).toBeNull();
    });

    it('requires a verified public seconds expression before accepting new overrides', async () => {
        mocks.options.mockResolvedValue({
            GroupRatio: { SD特惠: 1.6 },
            'billing_setting.plugin_billing_expr': {
                [publicExpression]: 'tier("base", u("tokens") * 0.78)',
                [privateExpression]: 'tier("base", u("seconds") * 1)',
            },
        });
        expect(await listPartnerModelPrices(tenantId, 'wholesale')).toEqual([]);
        await expect(
            savePartnerModelPrices(tenantId, 'wholesale', [{ ...modelIdentity, price_cny_per_second: 1.3 }]),
        ).rejects.toThrow('该模型的按秒计价基准无法核验。');
        expect(mocks.upsert).not.toHaveBeenCalled();
    });

    it('keeps partner prices when the public SKU expression and group multiplier change', async () => {
        const quoteArgs = { tenantId, groupKey: tier, model: sku };
        const before = await resolvePartnerModelPrice(quoteArgs);
        const customer = await loadPartnerModelQuotes(tenantId);
        const self = await loadPartnerModelQuotes(tenantId, { forOwner: true });
        const live = await mocks.live();
        mocks.live.mockResolvedValue({ ...live, GroupRatio: { SD特惠: 3, [billingGroup]: 1 } });
        mocks.options.mockResolvedValue({
            GroupRatio: { SD特惠: 3, [billingGroup]: 1 },
            'billing_setting.plugin_billing_expr': {
                [publicExpression]: 'tier("base", u("seconds") * 1.42)',
                [privateExpression]: 'tier("base", u("seconds") * 1)',
            },
        });
        const after = await resolvePartnerModelPrice(quoteArgs);
        expect(after).toEqual({ ...before, publicGroupRatio: 3 });
        expect(await loadPartnerModelQuotes(tenantId)).toEqual(customer);
        expect(await loadPartnerModelQuotes(tenantId, { forOwner: true })).toEqual(self);
    });

    it('requires a private-only dedicated plugin channel for the same exact provider and model', async () => {
        mocks.channels.mockResolvedValue([
            sourceChannel,
            { ...billingChannel, base_url: 'https://other.example.test' },
        ]);
        expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
        mocks.channels.mockResolvedValue([sourceChannel, { ...billingChannel, setting: '{}' }]);
        expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
        mocks.channels.mockResolvedValue([sourceChannel, { ...billingChannel, setting: sourceChannel.setting }]);
        expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
        mocks.channels.mockResolvedValue([sourceChannel, { ...billingChannel, group: `${billingGroup},SD特惠` }]);
        expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
        mocks.channels.mockResolvedValue([
            sourceChannel,
            { ...billingChannel, model_mapping: JSON.stringify({ [sku]: 'other' }) },
        ]);
        expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
        mocks.channels.mockResolvedValue([sourceChannel, { ...billingChannel, id: 99 }]);
        expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
    });

    it('guards customer margins and staged or unknown rate formulas', async () => {
        await expect(
            savePartnerModelPrices(tenantId, 'wholesale', [{ ...modelIdentity, price_cny_per_second: 1.51 }]),
        ).rejects.toMatchObject({ status: 409 });
        vi.stubEnv('PORTAL_SD_25_1080P_NOVIDEO_ENABLED', 'false');
        expect(await resolvePartnerModelPrice({ tenantId, groupKey: tier, model: sku })).toBeNull();
        vi.stubEnv('PORTAL_SD_25_1080P_NOVIDEO_ENABLED', 'true');
        for (const expression of [undefined, 'tier("base", u("tokens") * 1)', 'tier("base", u("seconds") * 0.78)']) {
            mocks.options.mockResolvedValue({
                GroupRatio: { SD特惠: 1.6 },
                ModelPrice: { [sku]: 0.78 },
                'billing_setting.plugin_billing_expr': {
                    [publicExpression]: 'tier("base", u("seconds") * 0.78)',
                    ...(expression !== undefined && { [privateExpression]: expression }),
                },
            });
            expect(await listPartnerModelPrices(tenantId, 'wholesale')).toMatchObject([
                { model: sku, cells: [{ route_ready: false }] },
            ]);
            expect(await loadPartnerNativePriceCells(tenantId)).toEqual([]);
            expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
            expect(await resolvePartnerModelPrice({ tenantId, groupKey: tier, model: sku })).toBeNull();
        }
    });
});

describe('partner text group defaults', () => {
    const textGroup = 'text-tier';
    const textModel = 'text-model';
    const addedTextModel = 'added-model';
    const imageModel = 'image-model';
    const textArgs = { tenantId, groupKey: textGroup, model: textModel };
    const defaults = { group_key: textGroup, wholesale_ratio: 0.5, retail_ratio: 0.6, owner_ratio: 0.45 };
    const modelOverride = { group_key: textGroup, model: textModel, condition: '' };
    const billingGroup = 'pp-text-1';
    const source = 'chat-group';
    const makeModel = (slug: string, modality: string) => ({
        id: slug,
        slug,
        display_name: slug,
        modality,
        upstream_map: { [textGroup]: { upstream_model: slug, channel_id: 42 } },
    });

    beforeEach(() => {
        mocks.groups.mockResolvedValue([
            { key: textGroup, newapi_group: source, display_name: 'Text', newapi_channel_ids: [42] },
        ]);
        mocks.models.mockImplementation(async (args) =>
            [makeModel(textModel, 'chat'), makeModel(addedTextModel, 'chat'), makeModel(imageModel, 'image')].filter(
                ({ slug }) => !args.where.slug || slug === args.where.slug,
            ),
        );
        mocks.options.mockResolvedValue({
            GroupRatio: { [source]: 1.5 },
            ModelPrice: {},
            ModelRatio: { [textModel]: 2, [addedTextModel]: 3, [imageModel]: 4 },
            CompletionRatio: {},
        });
        mocks.prices.mockResolvedValue([]);
        mocks.groupDefaults.mockResolvedValue([defaults]);
        mocks.live.mockResolvedValue({
            GroupRatio: { [source]: 1.5, [billingGroup]: 1 },
            UserUsableGroups: { [source]: source },
            GroupGroupRatio: {
                [partnerUserGroup(tenantId)]: { [billingGroup]: 0.6 },
                [partnerOwnerUserGroup(tenantId)]: { [billingGroup]: 0.45 },
            },
            'group_ratio_setting.group_special_usable_group': {
                [partnerUserGroup(tenantId)]: { [`+:${billingGroup}`]: billingGroup },
                [partnerOwnerUserGroup(tenantId)]: { [`+:${billingGroup}`]: billingGroup },
            },
        });
        mocks.channels.mockResolvedValue([
            { id: 42, status: 1, group: `${source},${billingGroup}`, models: textModel },
        ]);
        mocks.tenant.mockResolvedValue({ partner_price_sync_pending: false });
    });

    it('inherits for existing and new text models, applies independent model overrides, and excludes other modalities', async () => {
        mocks.prices.mockResolvedValue([
            { ...modelOverride, wholesale_ratio: 0.52, retail_ratio: null, owner_ratio: null },
        ]);
        expect(await resolvePartnerModelPrice(textArgs)).toMatchObject({ wholesaleRatio: 0.52, retailRatio: 0.6 });
        expect(await resolvePartnerModelPrice({ ...textArgs, forOwner: true })).toMatchObject({
            wholesaleRatio: 0.45,
            retailRatio: 0.45,
        });
        expect(await resolvePartnerModelPrice({ ...textArgs, model: addedTextModel })).toMatchObject({
            wholesaleRatio: 0.5,
            retailRatio: 0.6,
        });
        expect(await resolvePartnerModelPrice({ ...textArgs, model: imageModel })).toBeNull();
        expect(await listPartnerModelGroupDefaults(tenantId)).toEqual([{ ...defaults, group_name: 'Text' }]);
        expect(await listPartnerModelPrices(tenantId, 'retail')).toMatchObject([
            {
                model: textModel,
                supports_group_default: true,
                cells: [{ wholesale_ratio: 0.52, retail_ratio: null, effective_retail_ratio: 0.6 }],
            },
            { model: addedTextModel, supports_group_default: true, cells: [{ effective_wholesale_ratio: 0.5 }] },
        ]);
    });

    it('plans native prices from group defaults and publishes only a matching synced private route', async () => {
        expect(await loadPartnerNativePriceCells(tenantId)).toMatchObject([
            { model: textModel, owner: 0.45, retail: 0.6 },
            { model: addedTextModel, owner: 0.45, retail: 0.6 },
        ]);
        vi.stubEnv('PARTNER_NATIVE_BILLING_ROUTES', '[]');
        expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
        vi.stubEnv(
            'PARTNER_NATIVE_BILLING_ROUTES',
            JSON.stringify([{ groupKey: textGroup, model: textModel, condition: '', billingGroup, channelIds: [42] }]),
        );
        const key = `${textModel}\u0000${textGroup}`;
        expect((await loadPartnerModelQuotes(tenantId)).ratios).toEqual(new Map([[key, 0.6]]));
        expect((await loadPartnerModelQuotes(tenantId, { forOwner: true })).ratios).toEqual(new Map([[key, 0.45]]));
        mocks.tenant.mockResolvedValue({ partner_price_sync_pending: true });
        expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
    });

    it('rejects group defaults that conflict with active overrides and supports editing both atomically', async () => {
        mocks.prices.mockResolvedValue([
            { ...modelOverride, wholesale_ratio: null, retail_ratio: 0.55, owner_ratio: null },
        ]);
        const groupChanges = { wholesale: [{ group_key: textGroup, ratio: 0.58 }] };
        await expect(savePartnerModelPriceChanges(tenantId, {}, groupChanges)).rejects.toMatchObject({ status: 409 });
        expect(mocks.groupUpsert).not.toHaveBeenCalled();
        expect(mocks.resync).not.toHaveBeenCalled();
        await savePartnerModelPriceChanges(tenantId, { retail: [{ ...modelOverride, ratio: null }] }, groupChanges);
        expect(mocks.modelDelete).toHaveBeenCalledWith({ where: { tenant_id: tenantId, ...modelOverride } });
        expect(mocks.groupUpsert).toHaveBeenCalledWith(
            expect.objectContaining({ update: { wholesale_ratio: 0.58, retail_ratio: 0.6, owner_ratio: 0.45 } }),
        );
        expect(mocks.resync).toHaveBeenCalledExactlyOnceWith(tenantId);
    });

    it('does not open unpriced models and disallows new group retail until a model has wholesale', async () => {
        mocks.groupDefaults.mockResolvedValue([]);
        await expect(
            savePartnerModelPriceChanges(tenantId, {}, { retail: [{ group_key: textGroup, ratio: 0.6 }] }),
        ).rejects.toThrow('该档次还没有开放文本模型的批发价。');
        mocks.prices.mockResolvedValue([{ ...modelOverride, wholesale_ratio: 0.5 }]);
        await savePartnerModelPriceChanges(tenantId, {}, { retail: [{ group_key: textGroup, ratio: 0.6 }] });
        mocks.groupDefaults.mockResolvedValue([{ ...defaults, wholesale_ratio: null }]);
        expect(await resolvePartnerModelPrice({ ...textArgs, model: addedTextModel })).toBeNull();
    });
});
