import { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    groups: vi.fn(),
    models: vi.fn(),
    prices: vi.fn(),
    upsert: vi.fn(),
    groupDefaults: vi.fn(),
    groupUpsert: vi.fn(),
    groupUpdate: vi.fn(),
    groupDelete: vi.fn(),
    wholesaleTemplates: vi.fn(),
    wholesaleGroupTemplates: vi.fn(),
    wholesaleTemplateUpsert: vi.fn(),
    wholesaleTemplateDelete: vi.fn(),
    wholesaleGroupUpsert: vi.fn(),
    wholesaleGroupUpdate: vi.fn(),
    wholesaleGroupDelete: vi.fn(),
    comparison: vi.fn(),
    modelDelete: vi.fn(),
    options: vi.fn(),
    resync: vi.fn(),
    live: vi.fn(),
    channels: vi.fn(),
    policyVersion: vi.fn(),
    tenant: vi.fn(),
    tenants: vi.fn(),
    tenantUpdate: vi.fn(),
    tenantUpdateMany: vi.fn(),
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
            update: mocks.groupUpdate,
            deleteMany: mocks.groupDelete,
        },
        partnerWholesaleTierModelPrice: {
            findMany: mocks.wholesaleTemplates,
            upsert: mocks.wholesaleTemplateUpsert,
            deleteMany: mocks.wholesaleTemplateDelete,
        },
        partnerWholesaleTierGroupDefault: {
            findMany: mocks.wholesaleGroupTemplates,
            upsert: mocks.wholesaleGroupUpsert,
            updateMany: mocks.wholesaleGroupUpdate,
            deleteMany: mocks.wholesaleGroupDelete,
        },
        partnerRequest: { findFirst: async () => null },
        tenant: {
            update: mocks.tenantUpdate,
            updateMany: mocks.tenantUpdateMany,
            findUnique: mocks.tenant,
            findMany: mocks.tenants,
        },
        $queryRaw: async () => [],
    };
    return { prisma: { ...db, $transaction: (work: (tx: typeof db) => Promise<unknown>) => work(db) } };
});
vi.mock('@/lib/admin/platform-media-lock', () => ({
    withPlatformMediaPublication: async (work: () => Promise<unknown>) => work(),
}));
vi.mock('@/lib/admin/pricing-publish-lock', () => ({
    assertPricingCatalogWritable: async () => undefined,
    PricingPublishError: class extends Error {},
}));
vi.mock('@/lib/newapi/client', () => ({
    getPricingPublishOptions: mocks.options,
    getSaleRuleOptions: mocks.live,
    listChannelsForCatalogSync: mocks.channels,
    getLLmRoutePricingVersion: mocks.policyVersion,
}));
vi.mock('@/lib/newapi/quota-units', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/newapi/quota-units')>()),
    USD_TO_CNY_RATE: 1,
}));
vi.mock('@/lib/partner/pricing-sync', () => ({ resyncPartnerPricing: mocks.resync }));
vi.mock('@/lib/partner/admin-price-comparison', () => ({ loadPartnerAdminPriceComparison: mocks.comparison }));

import {
    loadPartnerNativePriceCells,
    loadPartnerModelQuotes,
    listPartnerModelGroupDefaults,
    listPartnerModelPrices,
    listPartnerPurchaseMarkups,
    listPartnerRetailMarkups,
    listPartnerWholesaleTemplate,
    partnerRateEditSchema,
    refreshPartnerPurchaseMarkups,
    resolvePartnerModelPrice,
    savePartnerWholesaleTemplate,
    savePartnerModelPriceChanges,
    savePartnerModelPrices,
    updatePartnerWholesaleTier,
} from '@/lib/partner/model-pricing';
import { partnerOwnerUserGroup, partnerUserGroup } from '@/lib/partner/group';
import { buildImageResolutionExpression } from '@/lib/admin/pricing-image-expression';
import { PartnerPricingSyncPendingError } from '@/lib/partner/errors';
import * as officialRates from '@/lib/seedance/official-rates';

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
    vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'false');
    mocks.policyVersion.mockResolvedValue(1);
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
    // Existing fixtures seed legacy wholesale rows. Model the migration's A-tier
    // template while keeping retail and owner fields tenant-scoped in partner rows.
    mocks.wholesaleTemplates.mockImplementation(async () =>
        (await mocks.prices()).flatMap((row: (typeof rows)[number]) =>
            row.wholesale_ratio == null
                ? []
                : [
                      {
                          group_key: row.group_key,
                          model: row.model,
                          condition: row.condition,
                          wholesale_ratio: row.wholesale_ratio,
                      },
                  ],
        ),
    );
    mocks.wholesaleGroupTemplates.mockImplementation(async () =>
        (await mocks.groupDefaults()).flatMap((row: Record<string, unknown>) => {
            const hasWholesale = row.wholesale_ratio != null;
            const hasMarkup = row.purchase_markup_percent != null;
            if (!hasWholesale && !hasMarkup) return [];
            return [
                {
                    tier: 'A',
                    group_key: row.group_key,
                    wholesale_ratio: row.wholesale_ratio,
                    purchase_markup_percent: row.purchase_markup_percent,
                    purchase_markup_ratios: row.purchase_markup_ratios,
                    updated_at: row.updated_at ?? new Date('2026-12-10T00:00:00Z'),
                },
            ];
        }),
    );
    mocks.live.mockResolvedValue({});
    mocks.channels.mockResolvedValue([]);
    mocks.tenantUpdateMany.mockResolvedValue({ count: 1 });
    mocks.tenant.mockResolvedValue({
        id: tenantId,
        partner_owner_id: 'owner-id',
        partner_wholesale_tier: 'A',
        price_revision: 1,
        partner_price_sync_pending: false,
    });
    mocks.tenants.mockResolvedValue([{ id: tenantId, price_revision: 1 }]);
    mocks.wholesaleTemplateUpsert.mockResolvedValue({});
    mocks.wholesaleTemplateDelete.mockResolvedValue({ count: 1 });
    mocks.wholesaleGroupUpsert.mockResolvedValue({});
    mocks.wholesaleGroupUpdate.mockResolvedValue({ count: 1 });
    mocks.wholesaleGroupDelete.mockResolvedValue({ count: 1 });
});

afterEach(() => vi.unstubAllEnvs());

describe('partner video prices', () => {
    it('does not report tenant billing-route readiness on a shared wholesale template', async () => {
        mocks.wholesaleTemplates.mockResolvedValue([
            { group_key: groupKey, model, condition: '480p·video', wholesale_ratio: 0.75 },
        ]);
        mocks.comparison.mockResolvedValue({ group_comparisons: [], model_comparisons: [] });

        const template = await listPartnerWholesaleTemplate('A');
        const templateCell = template.prices[0]?.cells.find((priceCell) => priceCell.condition === '480p·video');

        expect(templateCell?.route_ready).toBeUndefined();
        expect(templateCell?.wholesale_ratio).toBe(0.75);
    });

    it('reads wholesale from the assigned tier while retaining tenant retail and owner rates', async () => {
        mocks.tenant.mockResolvedValue({ partner_wholesale_tier: 'B' });
        mocks.prices.mockResolvedValue([{ ...rows[1], wholesale_ratio: 0.99, retail_ratio: 0.8, owner_ratio: 0.9 }]);
        mocks.wholesaleTemplates.mockResolvedValue([
            { group_key: groupKey, model, condition: '480p·video', wholesale_ratio: 0.75 },
        ]);

        const listed = await listPartnerModelPrices(tenantId, 'wholesale');

        expect(mocks.wholesaleTemplates).toHaveBeenCalledWith({
            where: { tier: 'B', group_key: undefined, model: undefined },
        });
        expect(listed[0].cells).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    condition: '480p·video',
                    wholesale_ratio: 0.75,
                    effective_wholesale_ratio: 0.75,
                    retail_ratio: 0.8,
                    owner_ratio: 0.9,
                }),
            ]),
        );
    });

    it('updates only tier A and synchronizes every assigned partner', async () => {
        const secondTenantId = '22222222-3333-4444-5555-666666666666';
        mocks.tenants.mockResolvedValue([
            { id: tenantId, price_revision: 1 },
            { id: secondTenantId, price_revision: 4 },
        ]);

        await savePartnerWholesaleTemplate('A', [{ group_key: groupKey, model, condition: '480p·video', ratio: 0.75 }]);

        expect(mocks.wholesaleTemplateUpsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                where: {
                    tier_group_key_model_condition: {
                        tier: 'A',
                        group_key: groupKey,
                        model,
                        condition: '480p·video',
                    },
                },
                create: expect.objectContaining({ tier: 'A', wholesale_ratio: 0.75 }),
            }),
        );
        expect(mocks.tenantUpdateMany).toHaveBeenNthCalledWith(1, {
            where: { id: tenantId, price_revision: 1, partner_price_sync_pending: false },
            data: { price_revision: { increment: 1 }, partner_price_sync_pending: true },
        });
        expect(mocks.tenantUpdateMany).toHaveBeenNthCalledWith(2, {
            where: { id: secondTenantId, price_revision: 4, partner_price_sync_pending: false },
            data: { price_revision: { increment: 1 }, partner_price_sync_pending: true },
        });
        expect(mocks.resync).toHaveBeenNthCalledWith(1, tenantId);
        expect(mocks.resync).toHaveBeenNthCalledWith(2, secondTenantId);
    });

    it('keeps a committed tier template pending when any partner sync fails', async () => {
        mocks.resync.mockRejectedValueOnce(new Error('new-api unavailable'));

        await expect(
            savePartnerWholesaleTemplate('A', [{ group_key: groupKey, model, condition: '480p·video', ratio: 0.75 }]),
        ).rejects.toBeInstanceOf(PartnerPricingSyncPendingError);

        expect(mocks.wholesaleTemplateUpsert).toHaveBeenCalledOnce();
        expect(mocks.tenantUpdateMany).toHaveBeenCalledWith({
            where: { id: tenantId, price_revision: 1, partner_price_sync_pending: false },
            data: { price_revision: { increment: 1 }, partner_price_sync_pending: true },
        });
    });

    it('assigns a partner to the new tier after validating its preserved retail price', async () => {
        mocks.wholesaleTemplates.mockImplementation(async ({ where }) =>
            where.tier === 'B'
                ? [
                      { group_key: groupKey, model, condition: '', wholesale_ratio: 0.6 },
                      { group_key: groupKey, model, condition: '480p·video', wholesale_ratio: 0.75 },
                  ]
                : [{ group_key: groupKey, model, condition: '', wholesale_ratio: 0.6 }],
        );

        await updatePartnerWholesaleTier(tenantId, 'B');

        expect(mocks.tenantUpdateMany).toHaveBeenCalledWith({
            where: {
                id: tenantId,
                partner_wholesale_tier: 'A',
                price_revision: 1,
                partner_price_sync_pending: false,
            },
            data: { price_revision: { increment: 1 }, partner_price_sync_pending: true },
        });
        expect(mocks.tenantUpdate).toHaveBeenCalledWith({
            where: { id: tenantId },
            data: { partner_wholesale_tier: 'B' },
        });
        expect(mocks.upsert).not.toHaveBeenCalled();
        expect(mocks.resync).toHaveBeenCalledExactlyOnceWith(tenantId);
    });

    it('rejects a tier assignment when the existing retail price is below the destination wholesale price', async () => {
        mocks.wholesaleTemplates.mockImplementation(async ({ where }) =>
            where.tier === 'B'
                ? [
                      { group_key: groupKey, model, condition: '', wholesale_ratio: 0.6 },
                      { group_key: groupKey, model, condition: '480p·video', wholesale_ratio: 0.85 },
                  ]
                : [{ group_key: groupKey, model, condition: '', wholesale_ratio: 0.6 }],
        );

        await expect(updatePartnerWholesaleTier(tenantId, 'B')).rejects.toMatchObject({ status: 409 });

        expect(mocks.tenantUpdate).not.toHaveBeenCalled();
        expect(mocks.resync).not.toHaveBeenCalled();
    });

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

    it('freezes all priced conditions in a native policy quote and publishes different condition ratios on the original group', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        vi.stubEnv('PARTNER_NATIVE_BILLING_ROUTES', '[]');
        const quote = await resolvePartnerModelPrice({ ...baseArgs, resolution: '480p', hasVideo: false });
        expect(quote).toMatchObject({
            policy: true,
            shared: false,
            nativeRetailGroupRatio: 0.82352941,
            conditionRates: {
                '480p·none': { wholesaleRatio: 0.6, retailRatio: 0.7, nativeRetailGroupRatio: 0.82352941 },
                '480p·video': { wholesaleRatio: 0.6, retailRatio: 0.8, nativeRetailGroupRatio: 0.94117647 },
            },
        });
        const cells = await loadPartnerNativePriceCells(tenantId);
        expect(cells).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    policy: true,
                    sourceGroup: 'SD官转',
                    condition: '480p·none',
                    retail: 0.82352941,
                }),
                expect.objectContaining({
                    policy: true,
                    sourceGroup: 'SD官转',
                    condition: '480p·video',
                    retail: 0.94117647,
                }),
            ]),
        );
        const conditions = Object.fromEntries(
            cells.flatMap((cell) => (cell.retail == null ? [] : [[cell.condition, cell.retail]])),
        );
        mocks.live.mockResolvedValue({
            GroupRatio: { SD官转: 1 },
            UserUsableGroups: { SD官转: 'SD官转' },
            'llmroute_pricing.rules': {
                version: 1,
                users: {},
                groups: {
                    [partnerUserGroup(tenantId)]: {
                        managed: true,
                        tiers: { SD官转: { models: { [model]: { conditions } } } },
                    },
                },
            },
        });
        mocks.channels.mockResolvedValue([
            {
                id: 13,
                status: 1,
                type: 61,
                group: 'SD官转',
                models: model,
                setting: '{"task_plugin_key":"llmroute_seedance"}',
            },
        ]);
        mocks.tenant.mockResolvedValue({ partner_price_sync_pending: false });
        const catalog = await loadPartnerModelQuotes(tenantId);
        expect(catalog.prices.get(`${model}\u0000${groupKey}`)).toMatchObject({
            billing_details: {
                mode: 'video_token',
                cells: expect.arrayContaining([
                    expect.objectContaining({ resolution: '480p', video_input: 'none', price: 32.2 }),
                    expect.objectContaining({ resolution: '480p', video_input: 'video', price: 22.4 }),
                ]),
            },
        });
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
        expect(mocks.wholesaleTemplateUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                update: { wholesale_ratio: 0.75 },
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

    it('saves shared wholesale and tenant self-use edits independently', async () => {
        const edit = { group_key: groupKey, model, condition: '480p·video' };
        await savePartnerModelPriceChanges(tenantId, {
            wholesale: [{ ...edit, ratio: 0.75 }],
            owner: [{ ...edit, ratio: 0.9 }],
        });
        expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                update: { wholesale_ratio: null, retail_ratio: 0.8, owner_ratio: 0.9 },
            }),
        );
        expect(mocks.wholesaleTemplateUpsert).toHaveBeenCalledWith(
            expect.objectContaining({ update: { wholesale_ratio: 0.75 } }),
        );
        expect(mocks.resync).toHaveBeenCalledTimes(2);
    });
});

describe('partner group purchase markup', () => {
    const firstCondition = '480p·none';
    const secondCondition = '480p·video';
    const groupDefault = { group_key: groupKey, wholesale_ratio: null, retail_ratio: null, owner_ratio: null };
    const snapshot = [
        { model, condition: firstCondition, ratio: 0.6 },
        { model, condition: secondCondition, ratio: 0.75 },
    ];
    const activeMarkup = {
        ...groupDefault,
        purchase_markup_percent: 20,
        purchase_markup_ratios: snapshot,
    };
    const setMarkup = [{ group_key: groupKey, markup_percent: 20 }];
    const automaticRule = { ...activeMarkup, tenant_id: tenantId, tenant: { price_revision: 4 } };

    it('stores a fixed wholesale amount for one condition alongside the group markup', async () => {
        const identity = { group_key: groupKey, model, condition: firstCondition };
        mocks.prices.mockResolvedValue([]);
        mocks.comparison.mockResolvedValue(purchaseComparison(23, 17.5));
        await savePartnerWholesaleTemplate('A', [{ ...identity, price_cny_per_million_tokens: 30 }], [], setMarkup);

        expect(mocks.wholesaleTemplateUpsert).toHaveBeenCalledExactlyOnceWith({
            where: { tier_group_key_model_condition: { tier: 'A', ...identity } },
            create: {
                tier: 'A',
                ...identity,
                wholesale_ratio: null,
                wholesale_fixed_cny: 30,
                wholesale_fixed_unit: 'million_tokens',
            },
            update: { wholesale_ratio: null, wholesale_fixed_cny: 30, wholesale_fixed_unit: 'million_tokens' },
        });
        expect(mocks.wholesaleGroupUpsert).toHaveBeenCalledOnce();
        mocks.groupDefaults.mockResolvedValue([activeMarkup]);
        mocks.wholesaleTemplates.mockResolvedValue([
            { ...identity, wholesale_ratio: null, wholesale_fixed_cny: 30, wholesale_fixed_unit: 'million_tokens' },
        ]);

        const withoutVideo = await resolvePartnerModelPrice({
            ...baseArgs,
            resolution: '480p',
            hasVideo: false,
            forOwner: true,
        });
        expect(withoutVideo).toMatchObject({ officialRateCny: 46, wholesaleRatio: 30 / 46 });
        expect(withoutVideo!.nativeBaseRateCny! * withoutVideo!.nativeWholesaleGroupRatio).toBeCloseTo(30, 6);
        const withVideo = await resolvePartnerModelPrice({
            ...baseArgs,
            resolution: '480p',
            hasVideo: true,
            forOwner: true,
        });
        expect(withVideo).toMatchObject({ wholesaleRatio: 0.75 });

        const getOfficialPrice = officialRates.arkOfficialPrice;
        const reference = vi
            .spyOn(officialRates, 'arkOfficialPrice')
            .mockImplementation((slug, resolution, hasVideo) =>
                slug === model && resolution === '480p' && !hasVideo
                    ? 50
                    : getOfficialPrice(slug, resolution, hasVideo),
            );
        try {
            const revised = await resolvePartnerModelPrice({
                ...baseArgs,
                resolution: '480p',
                hasVideo: false,
                forOwner: true,
            });
            expect(revised).toMatchObject({ officialRateCny: 50, wholesaleRatio: 30 / 50 });
        } finally {
            reference.mockRestore();
        }

        await savePartnerWholesaleTemplate('A', [{ ...identity, ratio: null }]);
        expect(mocks.wholesaleTemplateDelete).toHaveBeenCalledExactlyOnceWith({
            where: { tier: 'A', ...identity },
        });
    });

    it('saves independent fixed retail amounts, applies condition precedence, and clears to markup', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        mocks.live.mockResolvedValue({
            GroupRatio: { SD官转: 1 },
            'llmroute_pricing.rules': { version: 1, users: {}, groups: {} },
        });
        const modelWide = { group_key: groupKey, model, condition: '' };
        const specific = { ...modelWide, condition: firstCondition };
        mocks.groupDefaults.mockResolvedValue([{ ...groupDefault, retail_markup_percent: 20 }]);
        mocks.wholesaleTemplates.mockResolvedValue([
            { ...modelWide, wholesale_ratio: null, wholesale_fixed_cny: 10, wholesale_fixed_unit: 'million_tokens' },
        ]);
        mocks.prices.mockResolvedValue([]);
        await savePartnerModelPriceChanges(tenantId, {
            retail: [
                { ...modelWide, price_cny_per_million_tokens: 35 },
                { ...specific, price_cny_per_million_tokens: 30 },
            ],
        });
        expect(mocks.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({
                    ...specific,
                    retail_ratio: null,
                    retail_fixed_cny: 30,
                    retail_fixed_unit: 'million_tokens',
                    wholesale_ratio: null,
                }),
            }),
        );
        expect(mocks.wholesaleTemplateUpsert).not.toHaveBeenCalled();
        const fixedWhole = {
            ...modelWide,
            retail_ratio: null,
            retail_fixed_cny: 35,
            retail_fixed_unit: 'million_tokens',
        };
        const fixedSpecific = {
            ...specific,
            retail_ratio: null,
            retail_fixed_cny: 30,
            retail_fixed_unit: 'million_tokens',
        };
        mocks.prices.mockResolvedValue([fixedWhole, fixedSpecific]);
        const quote = (hasVideo: boolean) => resolvePartnerModelPrice({ ...baseArgs, resolution: '480p', hasVideo });
        expect(await quote(false)).toMatchObject({ officialRateCny: 46, retailRatio: 30 / 46 });
        expect(await quote(true)).toMatchObject({ officialRateCny: 28, retailRatio: 35 / 28 });
        const [listed] = await listPartnerModelPrices(tenantId, 'retail');
        expect(listed.cells[0]).toMatchObject({
            condition: '',
            retail_fixed_cny: 35,
            retail_fixed_unit: 'million_tokens',
        });
        const getOfficialPrice = officialRates.arkOfficialPrice;
        const reference = vi
            .spyOn(officialRates, 'arkOfficialPrice')
            .mockImplementation((slug, resolution, hasVideo) =>
                slug === model && resolution === '480p' && !hasVideo
                    ? 50
                    : getOfficialPrice(slug, resolution, hasVideo),
            );
        try {
            expect(await quote(false)).toMatchObject({ officialRateCny: 50, retailRatio: 30 / 50 });
        } finally {
            reference.mockRestore();
        }
        await expect(
            savePartnerModelPriceChanges(tenantId, { retail: [{ ...specific, price_cny_per_million_tokens: 9 }] }),
        ).rejects.toThrow('售价低于批发价');
        await savePartnerModelPriceChanges(tenantId, { retail: [{ ...specific, ratio: null }] });
        expect(mocks.modelDelete).toHaveBeenCalledWith({ where: { tenant_id: tenantId, ...specific } });
        mocks.prices.mockResolvedValue([fixedWhole]);
        expect(await quote(false)).toMatchObject({ retailRatio: 35 / 46 });
        await savePartnerModelPriceChanges(tenantId, { retail: [{ ...modelWide, ratio: null }] });
        expect(mocks.modelDelete).toHaveBeenCalledWith({ where: { tenant_id: tenantId, ...modelWide } });
        mocks.prices.mockResolvedValue([]);
        const inherited = await quote(false);
        expect(inherited!.retailRatio * inherited!.officialRateCny!).toBeCloseTo(12, 3);
    });

    it('uses the whole-model amount across different official baselines unless a condition has an override', async () => {
        const identity = { group_key: groupKey, model };
        mocks.prices.mockResolvedValue([]);
        await savePartnerWholesaleTemplate('A', [{ ...identity, condition: '', price_cny_per_million_tokens: 30 }]);
        expect(mocks.wholesaleTemplateUpsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                create: {
                    tier: 'A',
                    ...identity,
                    condition: '',
                    wholesale_ratio: null,
                    wholesale_fixed_cny: 30,
                    wholesale_fixed_unit: 'million_tokens',
                },
            }),
        );
        mocks.wholesaleTemplates.mockResolvedValue([
            {
                ...identity,
                condition: '',
                wholesale_ratio: null,
                wholesale_fixed_cny: 30,
                wholesale_fixed_unit: 'million_tokens',
            },
            {
                ...identity,
                condition: secondCondition,
                wholesale_ratio: null,
                wholesale_fixed_cny: 20,
                wholesale_fixed_unit: 'million_tokens',
            },
        ]);
        const [listed] = await listPartnerModelPrices(tenantId, 'wholesale');
        expect(listed.cells).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    condition: '',
                    wholesale_fixed_cny: 30,
                    wholesale_fixed_unit: 'million_tokens',
                }),
                expect.objectContaining({
                    condition: firstCondition,
                    base_cny: 46,
                    effective_wholesale_ratio: 30 / 46,
                }),
                expect.objectContaining({
                    condition: secondCondition,
                    base_cny: 28,
                    effective_wholesale_ratio: 20 / 28,
                }),
                expect.objectContaining({ condition: '720p·video', base_cny: 28, effective_wholesale_ratio: 30 / 28 }),
            ]),
        );
    });

    function purchaseComparison(withoutVideo: number, withVideo: number) {
        return {
            group_comparisons: [],
            model_comparisons: [
                {
                    group_key: groupKey,
                    model,
                    cells: [
                        { condition: firstCondition, amount: withoutVideo },
                        { condition: secondCondition, amount: withVideo },
                    ].map(({ condition, amount }) => ({
                        condition,
                        purchase_prices: [{ key: condition, label: '', amount, unit: 'million_tokens' }],
                        platform_prices: [],
                    })),
                },
            ],
        };
    }

    it('prioritizes the manual condition price, then the manual model price, then the purchase markup', async () => {
        mocks.groupDefaults.mockResolvedValue([activeMarkup]);
        mocks.prices.mockResolvedValue([
            { ...rows[0], wholesale_ratio: null, retail_ratio: 0.85 },
            { ...rows[1], wholesale_ratio: 0.7, retail_ratio: null },
        ]);
        const withoutVideo = { ...baseArgs, resolution: '480p', hasVideo: false };
        const withVideo = { ...baseArgs, resolution: '480p', hasVideo: true };
        expect(await resolvePartnerModelPrice(withoutVideo)).toMatchObject({ wholesaleRatio: 0.6 });
        expect(await resolvePartnerModelPrice(withVideo)).toMatchObject({ wholesaleRatio: 0.7 });
        const [listed] = await listPartnerModelPrices(tenantId, 'wholesale');
        expect(listed.cells).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    condition: firstCondition,
                    wholesale_ratio: null,
                    effective_wholesale_ratio: 0.6,
                    wholesale_source: 'purchase_markup',
                }),
                expect.objectContaining({
                    condition: secondCondition,
                    wholesale_ratio: 0.7,
                    effective_wholesale_ratio: 0.7,
                    purchase_markup_ratio: 0.75,
                }),
            ]),
        );
        mocks.prices.mockResolvedValue([
            { ...rows[0], wholesale_ratio: 0.65, retail_ratio: 0.85 },
            { ...rows[1], wholesale_ratio: 0.7, retail_ratio: null },
        ]);
        expect(await resolvePartnerModelPrice(withoutVideo)).toMatchObject({ wholesaleRatio: 0.65 });
        expect(await resolvePartnerModelPrice(withVideo)).toMatchObject({ wholesaleRatio: 0.7 });
        expect(mocks.comparison).not.toHaveBeenCalled();
    });

    it('withholds a native customer rate below the refreshed wholesale while keeping the self-use quote', async () => {
        mocks.groupDefaults.mockResolvedValue([activeMarkup]);
        mocks.prices.mockResolvedValue([{ ...rows[0], wholesale_ratio: null, retail_ratio: 0.65 }]);
        const withVideo = { ...baseArgs, resolution: '480p', hasVideo: true };
        expect(await resolvePartnerModelPrice(withVideo)).toBeNull();
        expect(await resolvePartnerModelPrice({ ...withVideo, forOwner: true })).toMatchObject({
            wholesaleRatio: 0.75,
            retailRatio: 0.75,
        });
        expect(await loadPartnerNativePriceCells(tenantId)).toMatchObject([
            { condition: firstCondition, retail: 0.76470588 },
            { condition: secondCondition, retail: null },
        ]);
        const [listed] = await listPartnerModelPrices(tenantId, 'retail');
        expect(listed.cells.every((cell) => cell.purchase_markup_ratio === undefined)).toBe(true);
        expect(listed.cells).toContainEqual(
            expect.objectContaining({
                condition: secondCondition,
                effective_wholesale_ratio: 0.75,
                effective_retail_ratio: 0.65,
            }),
        );
    });

    it('saves the purchase rule and the manual price together using the final wholesale rates', async () => {
        mocks.comparison.mockResolvedValue(purchaseComparison(23, 17.5));
        mocks.prices.mockResolvedValue([{ ...rows[0], wholesale_ratio: null, retail_ratio: 0.7 }]);
        await savePartnerModelPriceChanges(
            tenantId,
            { wholesale: [{ group_key: groupKey, model, condition: secondCondition, ratio: 0.65 }] },
            {},
            setMarkup,
        );
        expect(mocks.wholesaleGroupUpsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                where: { tier_group_key: { tier: 'A', group_key: groupKey } },
                create: expect.objectContaining({ purchase_markup_percent: 20, purchase_markup_ratios: snapshot }),
            }),
        );
        expect(mocks.wholesaleTemplateUpsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ update: { wholesale_ratio: 0.65 } }),
        );
        expect(mocks.tenantUpdateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: tenantId, price_revision: 1, partner_price_sync_pending: false },
                data: { price_revision: { increment: 1 }, partner_price_sync_pending: true },
            }),
        );
        expect(mocks.upsert).not.toHaveBeenCalled();
        expect(mocks.resync).toHaveBeenCalledExactlyOnceWith(tenantId);
    });

    it('clears only the purchase rule when a manual group default still exists', async () => {
        mocks.groupDefaults.mockResolvedValue([{ ...activeMarkup, wholesale_ratio: 0.5 }]);
        await savePartnerModelPriceChanges(tenantId, {}, {}, [{ group_key: groupKey, markup_percent: null }]);
        expect(mocks.groupDelete).not.toHaveBeenCalled();
        expect(mocks.wholesaleGroupUpsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                where: { tier_group_key: { tier: 'A', group_key: groupKey } },
                update: expect.objectContaining({
                    wholesale_ratio: 0.5,
                    purchase_markup_percent: null,
                    purchase_markup_ratios: Prisma.DbNull,
                }),
            }),
        );
        expect(mocks.comparison).not.toHaveBeenCalled();
        expect(mocks.resync).toHaveBeenCalledExactlyOnceWith(tenantId);
    });

    it('avoids reading procurement prices when no partner has an automatic rule', async () => {
        await refreshPartnerPurchaseMarkups();
        expect(mocks.comparison).not.toHaveBeenCalled();
        expect(mocks.tenantUpdateMany).not.toHaveBeenCalled();
    });

    it('stages an updated procurement snapshot for pricing reconciliation', async () => {
        mocks.groupDefaults.mockResolvedValue([automaticRule]);
        mocks.tenants.mockResolvedValue([{ id: tenantId, price_revision: 4 }]);
        mocks.comparison.mockResolvedValue(purchaseComparison(24, 17.5));
        await refreshPartnerPurchaseMarkups();
        expect(mocks.tenantUpdateMany).toHaveBeenCalledExactlyOnceWith({
            where: { id: tenantId, price_revision: 4, partner_price_sync_pending: false },
            data: { price_revision: { increment: 1 }, partner_price_sync_pending: true },
        });
        expect(mocks.wholesaleGroupUpdate).toHaveBeenCalledExactlyOnceWith({
            where: {
                tier: 'A',
                group_key: groupKey,
                updated_at: new Date('2026-12-10T00:00:00Z'),
                purchase_markup_percent: 20,
            },
            data: { purchase_markup_ratios: [{ ...snapshot[0], ratio: 0.626087 }, snapshot[1]] },
        });
    });

    it('refreshes a platform-owned pending gate only at its verified revision', async () => {
        mocks.groupDefaults.mockResolvedValue([automaticRule]);
        mocks.tenants.mockResolvedValue([{ id: tenantId, price_revision: 4, partner_price_sync_pending: true }]);
        mocks.comparison.mockResolvedValue(purchaseComparison(24, 17.5));
        const options = { groupKeys: [groupKey], gatedRevisions: new Map([[tenantId, 4]]) };
        await refreshPartnerPurchaseMarkups(options);
        expect(mocks.tenantUpdateMany).toHaveBeenCalledExactlyOnceWith({
            where: { id: tenantId, price_revision: 4, partner_price_sync_pending: true },
            data: { partner_price_sync_pending: true },
        });
        expect(mocks.wholesaleGroupUpdate).toHaveBeenCalledOnce();
        mocks.tenantUpdateMany.mockClear();
        mocks.wholesaleGroupUpdate.mockClear();
        await expect(
            refreshPartnerPurchaseMarkups({ ...options, gatedRevisions: new Map([[tenantId, 3]]) }),
        ).rejects.toMatchObject({ status: 409 });
        expect(mocks.tenantUpdateMany).not.toHaveBeenCalled();
        expect(mocks.wholesaleGroupUpdate).not.toHaveBeenCalled();
    });

    it('refreshes an interrupted pending publication in the ordinary scheduler', async () => {
        mocks.groupDefaults.mockResolvedValue([automaticRule]);
        mocks.tenants.mockResolvedValue([{ id: tenantId, price_revision: 4, partner_price_sync_pending: true }]);
        mocks.comparison.mockResolvedValue(purchaseComparison(24, 17.5));
        await refreshPartnerPurchaseMarkups();
        expect(mocks.tenantUpdateMany).toHaveBeenCalledExactlyOnceWith({
            where: { id: tenantId, price_revision: 4, partner_price_sync_pending: true },
            data: { price_revision: { increment: 1 }, partner_price_sync_pending: true },
        });
        expect(mocks.wholesaleGroupUpdate).toHaveBeenCalledOnce();
    });

    it('preserves the published snapshot when its source is unchanged or temporarily unavailable', async () => {
        mocks.groupDefaults.mockResolvedValue([automaticRule]);
        mocks.comparison.mockResolvedValueOnce(purchaseComparison(23, 17.5));
        await refreshPartnerPurchaseMarkups();
        expect(mocks.tenantUpdateMany).not.toHaveBeenCalled();
        expect(mocks.groupUpdate).not.toHaveBeenCalled();

        const error = new Error('procurement source unavailable');
        mocks.comparison.mockRejectedValueOnce(error);
        await expect(refreshPartnerPurchaseMarkups()).rejects.toBe(error);
        expect(mocks.tenantUpdateMany).not.toHaveBeenCalled();
        expect(mocks.groupUpdate).not.toHaveBeenCalled();
    });

    it('recomputes when costs are missing and skips writing when a concurrent edit has advanced the revision', async () => {
        mocks.groupDefaults.mockResolvedValue([automaticRule]);
        mocks.tenants.mockResolvedValue([{ id: tenantId, price_revision: 4 }]);
        mocks.comparison.mockResolvedValue({ group_comparisons: [], model_comparisons: [] });
        mocks.tenantUpdateMany.mockResolvedValueOnce({ count: 0 });
        await refreshPartnerPurchaseMarkups();
        expect(mocks.wholesaleGroupUpdate).not.toHaveBeenCalled();

        await refreshPartnerPurchaseMarkups();
        expect(mocks.wholesaleGroupUpdate).toHaveBeenCalledExactlyOnceWith({
            where: {
                tier: 'A',
                group_key: groupKey,
                updated_at: new Date('2026-12-10T00:00:00Z'),
                purchase_markup_percent: 20,
            },
            data: { purchase_markup_ratios: [] },
        });
    });

    it('defers a stale snapshot when the template rule changed before the refresh acquired its lock', async () => {
        mocks.groupDefaults.mockResolvedValue([automaticRule]);
        mocks.comparison.mockResolvedValue(purchaseComparison(24, 17.5));
        mocks.wholesaleGroupUpdate.mockResolvedValueOnce({ count: 0 });
        await refreshPartnerPurchaseMarkups();
        expect(mocks.wholesaleGroupUpdate).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    updated_at: new Date('2026-12-10T00:00:00Z'),
                    purchase_markup_percent: 20,
                }),
            }),
        );
    });
});

describe('partner group retail markup', () => {
    const withVideo = { ...baseArgs, resolution: '480p', hasVideo: true };
    const withoutVideo = { ...baseArgs, resolution: '480p', hasVideo: false };
    const defaults = { group_key: groupKey, wholesale_ratio: null, retail_ratio: null, owner_ratio: null };
    const markup = [{ group_key: groupKey, markup_percent: 20 }];
    const costRule = {
        purchase_markup_percent: 20,
        purchase_markup_ratios: [
            { model, condition: '480p·none', ratio: 0.6 },
            { model, condition: '480p·video', ratio: 0.75 },
        ],
    };

    it('derives condition prices from current wholesale and uses the same prices for native reconciliation', async () => {
        mocks.groupDefaults.mockResolvedValue([{ ...defaults, ...costRule, retail_markup_percent: 20 }]);
        mocks.prices.mockResolvedValue([]);
        expect(await resolvePartnerModelPrice(withoutVideo)).toMatchObject({ wholesaleRatio: 0.6, retailRatio: 0.72 });
        expect(await resolvePartnerModelPrice(withVideo)).toMatchObject({ wholesaleRatio: 0.75, retailRatio: 0.9 });
        expect(await resolvePartnerModelPrice({ ...withoutVideo, forOwner: true })).toMatchObject({
            wholesaleRatio: 0.6,
            retailRatio: 0.6,
        });
        expect(await loadPartnerNativePriceCells(tenantId)).toMatchObject([
            { condition: '480p·none', retail: 0.84705882 },
            { condition: '480p·video', retail: 1.05882353 },
        ]);

        const changedRule = {
            ...costRule,
            purchase_markup_ratios: [{ ...costRule.purchase_markup_ratios[0], ratio: 0.626087 }],
        };
        mocks.groupDefaults.mockResolvedValue([{ ...defaults, ...changedRule, retail_markup_percent: 20 }]);
        expect(await resolvePartnerModelPrice(withoutVideo)).toMatchObject({
            wholesaleRatio: 0.626087,
            retailRatio: 0.751305,
        });
        expect(await resolvePartnerModelPrice(withVideo)).toBeNull();
    });

    it('prefers manual condition and model rates and returns the automatic fallback to the partner', async () => {
        mocks.groupDefaults.mockResolvedValue([{ ...defaults, ...costRule, retail_markup_percent: 20 }]);
        mocks.prices.mockResolvedValue([
            { ...rows[0], wholesale_ratio: null, retail_ratio: 0.81 },
            { ...rows[1], retail_ratio: 0.84 },
        ]);
        expect(await resolvePartnerModelPrice(withoutVideo)).toMatchObject({ retailRatio: 0.81 });
        expect(await resolvePartnerModelPrice(withVideo)).toMatchObject({ retailRatio: 0.84 });
        const [listed] = await listPartnerModelPrices(tenantId, 'retail');
        expect(listed.cells).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    condition: '480p·none',
                    effective_retail_ratio: 0.81,
                    retail_markup_ratio: 0.72,
                }),
                expect.objectContaining({
                    condition: '480p·video',
                    effective_retail_ratio: 0.84,
                    retail_markup_ratio: 0.9,
                }),
            ]),
        );
        mocks.prices.mockResolvedValue([{ ...rows[0], wholesale_ratio: null, retail_ratio: null }]);
        expect(await resolvePartnerModelPrice(withoutVideo)).toMatchObject({ retailRatio: 0.72 });
    });

    it('does not sell at an over-cap automatic rate and keeps 0% equal to wholesale', async () => {
        mocks.prices.mockResolvedValue([{ ...rows[0], wholesale_ratio: 60, retail_ratio: null }]);
        mocks.groupDefaults.mockResolvedValue([{ ...defaults, retail_markup_percent: 100 }]);
        expect(await resolvePartnerModelPrice(withVideo)).toBeNull();
        expect(await resolvePartnerModelPrice({ ...withVideo, forOwner: true })).toMatchObject({ retailRatio: 60 });
        mocks.groupDefaults.mockResolvedValue([{ ...defaults, retail_markup_percent: 0 }]);
        expect(await resolvePartnerModelPrice(withVideo)).toMatchObject({ wholesaleRatio: 60, retailRatio: 60 });
    });

    it('rejects a new markup when the group has no wholesale rate or the resulting rate exceeds the cap', async () => {
        mocks.prices.mockResolvedValue([]);
        await expect(savePartnerModelPriceChanges(tenantId, {}, {}, [], markup)).rejects.toThrow(
            '分组「SD官转」还没有可用的批发价。',
        );
        mocks.prices.mockResolvedValue([{ ...rows[0], wholesale_ratio: 90, retail_ratio: null }]);
        await expect(savePartnerModelPriceChanges(tenantId, {}, {}, [], markup)).rejects.toThrow(
            '加价结果超出可设范围',
        );
        expect(mocks.groupUpsert).not.toHaveBeenCalled();
        expect(mocks.resync).not.toHaveBeenCalled();
    });

    it('saves manual and automatic retail edits together and keeps the purchase rule when clearing retail markup', async () => {
        mocks.groupDefaults.mockResolvedValue([{ ...defaults, ...costRule }]);
        mocks.prices.mockResolvedValue([]);
        const manualEdit = { group_key: groupKey, model, condition: '480p·video', ratio: 0.8 };
        await savePartnerModelPriceChanges(tenantId, { retail: [manualEdit] }, {}, [], markup);
        expect(mocks.groupUpsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ update: expect.objectContaining({ retail_markup_percent: 20 }) }),
        );
        expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ update: { retail_ratio: 0.8, wholesale_ratio: null, owner_ratio: null } }),
        );
        expect(mocks.tenantUpdate).toHaveBeenCalledWith(
            expect.objectContaining({ data: { price_revision: { increment: 1 }, partner_price_sync_pending: true } }),
        );
        expect(mocks.resync).toHaveBeenCalledExactlyOnceWith(tenantId);

        mocks.groupUpsert.mockClear();
        mocks.groupDefaults.mockResolvedValue([{ ...defaults, ...costRule, retail_markup_percent: 20 }]);
        await savePartnerModelPriceChanges(tenantId, {}, {}, [], [{ group_key: groupKey, markup_percent: null }]);
        expect(mocks.groupDelete).not.toHaveBeenCalled();
        expect(mocks.groupUpsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ update: expect.objectContaining({ retail_markup_percent: null }) }),
        );
        const { update } = mocks.groupUpsert.mock.lastCall![0];
        expect(update).not.toHaveProperty('purchase_markup_ratios');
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
        expect(mocks.wholesaleTemplateUpsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                update: { wholesale_ratio: null, wholesale_fixed_cny: 1.3, wholesale_fixed_unit: 'second' },
            }),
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

    it('uses the public plugin coefficient for exact per-second prices in policy mode and needs no private route', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        vi.stubEnv('PARTNER_NATIVE_BILLING_ROUTES', '[]');
        mocks.options.mockResolvedValue({
            GroupRatio: { SD特惠: 1.6 },
            'billing_setting.plugin_billing_expr': { [publicExpression]: 'tier("base", u("seconds") * 0.78)' },
        });
        const customerRatio = Number((1.5 / 0.78).toFixed(8));
        const ownerRatio = Number((1.2 / 0.78).toFixed(8));
        const scope = (ratio: number) => ({ managed: true, tiers: { SD特惠: { models: { [sku]: { ratio } } } } });
        mocks.live.mockResolvedValue({
            GroupRatio: { SD特惠: 1.6 },
            UserUsableGroups: { SD特惠: 'SD特惠' },
            'llmroute_pricing.rules': {
                version: 1,
                users: {},
                groups: {
                    [partnerUserGroup(tenantId)]: scope(customerRatio),
                    [partnerOwnerUserGroup(tenantId)]: scope(ownerRatio),
                },
            },
        });
        mocks.channels.mockResolvedValue([sourceChannel]);
        const quote = await resolvePartnerModelPrice({ tenantId, groupKey: tier, model: sku });
        expect(quote).toMatchObject({
            policy: true,
            retailRatio: 1.5,
            nativeRetailGroupRatio: customerRatio,
            nativeWholesaleGroupRatio: ownerRatio,
        });
        expect((await loadPartnerModelQuotes(tenantId)).prices.get(`${sku}\u0000${tier}`)).toMatchObject({
            billing_details: { mode: 'media', unit: 'cny_per_second', default_price: 1.5 },
        });
        expect(await loadPartnerNativePriceCells(tenantId)).toMatchObject([
            { owner: ownerRatio, retail: customerRatio },
        ]);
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
        expect(mocks.wholesaleTemplateUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                update: { wholesale_ratio: null, wholesale_fixed_cny: 1.2, wholesale_fixed_unit: 'second' },
            }),
        );
        mocks.wholesaleTemplates.mockResolvedValue([
            { ...modelIdentity, wholesale_ratio: null, wholesale_fixed_cny: 1.2, wholesale_fixed_unit: 'second' },
        ]);
        mocks.prices.mockResolvedValue([{ ...modelIdentity, wholesale_ratio: 1.2 }]);
        expect(await listPartnerModelPrices(tenantId, 'retail')).toMatchObject([
            { model: sku, cells: [{ effective_wholesale_ratio: 1.2, route_ready: false }] },
        ]);
        await savePartnerModelPrices(tenantId, 'retail', [{ ...modelIdentity, price_cny_per_second: 1.5 }]);
        expect(mocks.upsert).toHaveBeenLastCalledWith(
            expect.objectContaining({
                update: { retail_ratio: null, retail_fixed_cny: 1.5, retail_fixed_unit: 'second', owner_ratio: null },
            }),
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
        ).rejects.toThrow('该模型或规格的计价单位无法核验');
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

describe('partner generic task-plugin fixed-second prices', () => {
    const tier = 'vendor-video-tier';
    const slug = 'provider-video-model';
    const billingGroup = 'provider-video';

    it('loads the mapped plugin fixed-second rate into the shared wholesale template', async () => {
        mocks.groups.mockResolvedValue([{ key: tier, newapi_group: billingGroup, newapi_channel_ids: [42] }]);
        mocks.models.mockResolvedValue([
            {
                id: 'provider-video-id',
                slug,
                display_name: 'Provider video',
                modality: 'video',
                upstream_map: { [tier]: { upstream_model: slug, channel_id: 42 } },
            },
        ]);
        mocks.options.mockResolvedValue({
            GroupRatio: { [billingGroup]: 1.4 },
            'billing_setting.plugin_billing_expr': {
                [`other-plugin::${slug}`]: 'tier("base", u("seconds") * 0.99)',
                [`provider-video-plugin::${slug}`]: 'tier("base", u("seconds") * 0.35)',
            },
        });
        mocks.channels.mockResolvedValue([
            { id: 42, type: 65, setting: '{"task_plugin_key":"provider-video-plugin"}' },
        ]);

        const [row] = await listPartnerModelPrices(tenantId, 'wholesale');

        expect(row).toMatchObject({
            group_key: tier,
            model: slug,
            basis: 'fixed_video_second',
            wholesale_amount_unit: 'second',
            base_prices: [{ key: 'second', unit: 'second', amount: 1 }],
            fixed_second_platform_base_cny: 0.35,
        });
        expect(mocks.channels).toHaveBeenCalledTimes(1);
    });

    it('keeps plugin-second models out of the template when the mapped channel price is missing or unsupported', async () => {
        mocks.groups.mockResolvedValue([{ key: tier, newapi_group: billingGroup, newapi_channel_ids: [42] }]);
        mocks.models.mockResolvedValue([
            {
                id: 'provider-video-id',
                slug,
                display_name: 'Provider video',
                upstream_map: { [tier]: { upstream_model: slug, channel_id: 42 } },
            },
        ]);
        mocks.options.mockResolvedValue({
            GroupRatio: { [billingGroup]: 1.4 },
            'billing_setting.plugin_billing_expr': {
                [`different-plugin::${slug}`]: 'tier("base", u("seconds") * 0.35)',
            },
        });
        mocks.channels.mockResolvedValue([
            { id: 42, type: 65, setting: '{"task_plugin_key":"provider-video-plugin"}' },
        ]);

        expect(await listPartnerModelPrices(tenantId, 'wholesale')).toEqual([]);

        mocks.options.mockResolvedValue({
            GroupRatio: { [billingGroup]: 1.4 },
            'billing_setting.plugin_billing_expr': {
                [`provider-video-plugin::${slug}`]: 'tier("base", u("tokens") * 0.35)',
            },
        });
        expect(await listPartnerModelPrices(tenantId, 'wholesale')).toEqual([]);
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
        mocks.groups.mockImplementation(
            async (args?: {
                where?: {
                    key?: string | { in?: string[] };
                    enabled?: boolean;
                    upstream_present?: boolean;
                };
            }) => {
                const rows = [
                    {
                        key: textGroup,
                        newapi_group: source,
                        display_name: 'Text',
                        newapi_channel_ids: [42],
                        enabled: true,
                        upstream_present: true,
                    },
                    {
                        key: 'removed-group',
                        newapi_group: 'removed-billing',
                        display_name: 'Removed',
                        newapi_channel_ids: [],
                        enabled: false,
                        upstream_present: false,
                    },
                ];
                const where = args?.where;
                const keys =
                    typeof where?.key === 'object' && where.key !== null && Array.isArray(where.key.in)
                        ? where.key.in
                        : null;
                return rows.filter(
                    (row) =>
                        (typeof where?.key !== 'string' || row.key === where.key) &&
                        (!keys || keys.includes(row.key)) &&
                        (where?.enabled === undefined || row.enabled === where.enabled) &&
                        (where?.upstream_present === undefined || row.upstream_present === where.upstream_present),
                );
            },
        );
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
                [partnerUserGroup(tenantId)]: { [billingGroup]: 0.6, [source]: 0.6 },
                [partnerOwnerUserGroup(tenantId)]: { [billingGroup]: 0.45, [source]: 1 },
            },
            'group_ratio_setting.group_special_usable_group': {
                [partnerUserGroup(tenantId)]: { [`+:${billingGroup}`]: billingGroup },
                [partnerOwnerUserGroup(tenantId)]: { [`+:${billingGroup}`]: billingGroup },
            },
        });
        mocks.channels.mockResolvedValue([
            { id: 42, status: 1, group: `${source},${billingGroup}`, models: `${textModel},${addedTextModel}` },
        ]);
        mocks.tenant.mockResolvedValue({ partner_price_sync_pending: false });
    });

    it('inherits for existing and new text models, applies independent model overrides, and excludes other modalities', async () => {
        mocks.prices.mockResolvedValue([
            { ...modelOverride, wholesale_ratio: 0.52, retail_ratio: null, owner_ratio: null },
        ]);
        expect(await resolvePartnerModelPrice(textArgs)).toMatchObject({
            wholesaleRatio: 0.52,
            retailRatio: 0.6,
            shared: true,
        });
        expect(await resolvePartnerModelPrice({ ...textArgs, forOwner: true })).toMatchObject({
            wholesaleRatio: 0.45,
            retailRatio: 1,
            nativeRetailGroupRatio: 1,
        });
        expect(await resolvePartnerModelPrice({ ...textArgs, model: addedTextModel })).toMatchObject({
            wholesaleRatio: 0.5,
            retailRatio: 0.6,
        });
        expect(await resolvePartnerModelPrice({ ...textArgs, model: imageModel })).toBeNull();
        expect(await listPartnerModelGroupDefaults(tenantId)).toEqual([
            { ...defaults, group_name: 'Text', billing_group: source },
        ]);
        expect(await listPartnerModelPrices(tenantId, 'retail')).toMatchObject([
            {
                model: textModel,
                supports_group_default: true,
                cells: [{ wholesale_ratio: 0.52, retail_ratio: null, effective_retail_ratio: 0.6 }],
            },
            { model: addedTextModel, supports_group_default: true, cells: [{ effective_wholesale_ratio: 0.5 }] },
        ]);
    });

    it('requires group pricing for new token model overrides while allowing legacy overrides to be cleared', async () => {
        mocks.wholesaleTemplates.mockResolvedValue([{ ...modelOverride, wholesale_ratio: 0.52 }]);
        await expect(savePartnerWholesaleTemplate('A', [{ ...modelOverride, ratio: 0.53 }])).rejects.toThrow(
            '请按分组设置',
        );
        await expect(
            savePartnerWholesaleTemplate('A', [{ ...modelOverride, price_cny_per_million_tokens: 30 }]),
        ).rejects.toThrow('计价单位无法核验');
        await savePartnerWholesaleTemplate('A', [{ ...modelOverride, ratio: null }]);
        expect(mocks.wholesaleTemplateDelete).toHaveBeenCalledWith({ where: { tier: 'A', ...modelOverride } });
    });

    it('rejects individual token retail prices and permits legacy retail override removal', async () => {
        mocks.prices.mockResolvedValue([{ ...modelOverride, retail_ratio: 0.55 }]);
        await expect(
            savePartnerModelPriceChanges(tenantId, { retail: [{ ...modelOverride, ratio: 0.65 }] }),
        ).rejects.toThrow('请按分组设置');
        await expect(
            savePartnerModelPriceChanges(tenantId, {
                retail: [{ ...modelOverride, price_cny_per_million_tokens: 30 }],
            }),
        ).rejects.toThrow('计价单位无法核验');
        await savePartnerModelPriceChanges(tenantId, { retail: [{ ...modelOverride, ratio: null }] });
        expect(mocks.modelDelete).toHaveBeenCalledWith({ where: { tenant_id: tenantId, ...modelOverride } });
    });

    it('stores native per-call and flat per-image wholesale prices and resolves them against changing bases', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        mocks.live.mockResolvedValue({
            GroupRatio: { [source]: 1 },
            'llmroute_pricing.rules': { version: 1, users: {}, groups: {} },
        });
        const callModel = 'call-model';
        const identity = { group_key: textGroup, model: callModel, condition: '' };
        const imageIdentity = { ...identity, model: imageModel };
        mocks.models.mockImplementation(async (args) =>
            [makeModel(callModel, 'video'), makeModel(imageModel, 'image')].filter(
                ({ slug }) => !args.where.slug || args.where.slug === slug,
            ),
        );
        mocks.options.mockResolvedValue({
            GroupRatio: { [source]: 1 },
            ModelPrice: { [callModel]: 0.5, [imageModel]: 0.4 },
        });
        await savePartnerWholesaleTemplate('A', [
            { ...identity, price_cny_per_call: 0.25 },
            { ...imageIdentity, price_cny_per_image: 0.2 },
        ]);
        expect(mocks.wholesaleTemplateUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: {
                    tier: 'A',
                    ...identity,
                    wholesale_ratio: null,
                    wholesale_fixed_cny: 0.25,
                    wholesale_fixed_unit: 'call',
                },
            }),
        );
        expect(mocks.wholesaleTemplateUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: {
                    tier: 'A',
                    ...imageIdentity,
                    wholesale_ratio: null,
                    wholesale_fixed_cny: 0.2,
                    wholesale_fixed_unit: 'image',
                },
            }),
        );
        mocks.wholesaleTemplates.mockResolvedValue([
            { ...identity, wholesale_ratio: null, wholesale_fixed_cny: 0.25, wholesale_fixed_unit: 'call' },
            { ...imageIdentity, wholesale_ratio: null, wholesale_fixed_cny: 0.2, wholesale_fixed_unit: 'image' },
        ]);
        expect(await listPartnerModelPrices(tenantId, 'wholesale')).toMatchObject([
            {
                model: callModel,
                wholesale_amount_unit: 'call',
                cells: [{ wholesale_fixed_cny: 0.25, effective_wholesale_ratio: 0.5 }],
            },
            {
                model: imageModel,
                wholesale_amount_unit: 'image',
                cells: [{ wholesale_fixed_cny: 0.2, effective_wholesale_ratio: 0.5 }],
            },
        ]);
        mocks.options.mockResolvedValue({
            GroupRatio: { [source]: 1 },
            ModelPrice: { [callModel]: 1, [imageModel]: 0.8 },
        });
        expect(await resolvePartnerModelPrice({ tenantId, groupKey: textGroup, model: callModel })).toMatchObject({
            wholesaleRatio: 0.25,
            basePrices: [{ unit: 'call', amount: 1 }],
        });
        expect(await resolvePartnerModelPrice({ tenantId, groupKey: textGroup, model: imageModel })).toMatchObject({
            wholesaleRatio: 0.25,
            basePrices: [{ unit: 'call', amount: 0.8 }],
        });
        await expect(savePartnerWholesaleTemplate('A', [{ ...identity, price_cny_per_image: 0.25 }])).rejects.toThrow(
            '计价单位无法核验',
        );
    });

    it('stores per-call and flat per-image retail amounts and derives unchanged prices from new bases', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        const callModel = 'call-model';
        const identity = { group_key: textGroup, model: callModel, condition: '' };
        const imageIdentity = { ...identity, model: imageModel };
        mocks.models.mockImplementation(async (args) =>
            [makeModel(callModel, 'video'), makeModel(imageModel, 'image')].filter(
                ({ slug }) => !args.where.slug || args.where.slug === slug,
            ),
        );
        mocks.options.mockResolvedValue({
            GroupRatio: { [source]: 1 },
            ModelPrice: { [callModel]: 1, [imageModel]: 0.8 },
        });
        mocks.wholesaleTemplates.mockResolvedValue([
            { ...identity, wholesale_ratio: null, wholesale_fixed_cny: 0.25, wholesale_fixed_unit: 'call' },
            { ...imageIdentity, wholesale_ratio: null, wholesale_fixed_cny: 0.2, wholesale_fixed_unit: 'image' },
        ]);
        await savePartnerModelPriceChanges(tenantId, {
            retail: [
                { ...identity, price_cny_per_call: 0.4 },
                { ...imageIdentity, price_cny_per_image: 0.3 },
            ],
        });
        expect(mocks.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({
                    ...identity,
                    retail_fixed_cny: 0.4,
                    retail_fixed_unit: 'call',
                    retail_ratio: null,
                }),
            }),
        );
        expect(mocks.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({
                    ...imageIdentity,
                    retail_fixed_cny: 0.3,
                    retail_fixed_unit: 'image',
                    retail_ratio: null,
                }),
            }),
        );
        mocks.prices.mockResolvedValue([
            { ...identity, retail_ratio: null, retail_fixed_cny: 0.4, retail_fixed_unit: 'call' },
            { ...imageIdentity, retail_ratio: null, retail_fixed_cny: 0.3, retail_fixed_unit: 'image' },
        ]);
        mocks.options.mockResolvedValue({
            GroupRatio: { [source]: 1 },
            ModelPrice: { [callModel]: 2, [imageModel]: 0.4 },
        });
        expect(await resolvePartnerModelPrice({ tenantId, groupKey: textGroup, model: callModel })).toMatchObject({
            retailRatio: 0.2,
            wholesaleRatio: 0.125,
        });
        expect(await resolvePartnerModelPrice({ tenantId, groupKey: textGroup, model: imageModel })).toMatchObject({
            retailRatio: 0.3 / 0.4,
            wholesaleRatio: 0.5,
        });
        await expect(
            savePartnerModelPriceChanges(tenantId, { retail: [{ ...imageIdentity, price_cny_per_call: 0.3 }] }),
        ).rejects.toThrow('计价单位无法核验');
        mocks.prices.mockResolvedValue([
            { ...imageIdentity, retail_ratio: null, retail_fixed_cny: 0.3, retail_fixed_unit: 'call' },
        ]);
        // A stale price unit cannot silently inherit the former group retail ratio.
        expect(await resolvePartnerModelPrice({ tenantId, groupKey: textGroup, model: imageModel })).toBeNull();
    });

    it('bills group-priced chat models in the public tier group without any provisioned private route', async () => {
        expect(await loadPartnerNativePriceCells(tenantId)).toMatchObject([
            { model: textModel, owner: 1, retail: 0.6, shared: true },
            { model: addedTextModel, owner: 1, retail: 0.6, shared: true },
        ]);
        vi.stubEnv('PARTNER_NATIVE_BILLING_ROUTES', '[]');
        const textKey = `${textModel}\u0000${textGroup}`;
        const addedKey = `${addedTextModel}\u0000${textGroup}`;
        expect((await loadPartnerModelQuotes(tenantId)).ratios).toEqual(
            new Map([
                [textKey, 0.6],
                [addedKey, 0.6],
            ]),
        );
        expect((await loadPartnerModelQuotes(tenantId, { forOwner: true })).ratios).toEqual(
            new Map([
                [textKey, 0.45],
                [addedKey, 0.45],
            ]),
        );
    });

    it('publishes different model retail rates and exact owner price on the same public group in policy mode', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        vi.stubEnv('PARTNER_NATIVE_BILLING_ROUTES', '[]');
        mocks.prices.mockResolvedValue([{ ...modelOverride, retail_ratio: 0.55 }]);
        const modelPolicy = (first: number, added: number) => ({
            managed: true,
            tiers: {
                [source]: {
                    models: {
                        [textModel]: { ratio: first },
                        [addedTextModel]: { ratio: added },
                    },
                },
            },
        });
        const live = await mocks.live();
        mocks.live.mockResolvedValue({
            ...live,
            'llmroute_pricing.rules': {
                version: 1,
                users: {},
                groups: {
                    [partnerUserGroup(tenantId)]: modelPolicy(0.55, 0.6),
                    [partnerOwnerUserGroup(tenantId)]: modelPolicy(0.45, 0.45),
                },
            },
        });
        expect((await loadPartnerModelQuotes(tenantId)).ratios).toEqual(
            new Map([
                [`${textModel}\u0000${textGroup}`, 0.55],
                [`${addedTextModel}\u0000${textGroup}`, 0.6],
            ]),
        );
        expect(await resolvePartnerModelPrice({ ...textArgs, forOwner: true })).toMatchObject({
            policy: true,
            shared: false,
            wholesaleRatio: 0.45,
            retailRatio: 0.45,
            nativeRetailGroupRatio: 0.45,
        });
        expect(await loadPartnerNativePriceCells(tenantId)).toMatchObject([
            { model: textModel, policy: true, owner: 0.45, retail: 0.55 },
            { model: addedTextModel, policy: true, owner: 0.45, retail: 0.6 },
            { model: imageModel, policy: true, owner: 0.45, retail: 0.6 },
        ]);
    });

    it('prices all image component tokens from the verified native expression in C', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        vi.stubEnv('PARTNER_NATIVE_BILLING_ROUTES', '[]');
        mocks.models.mockResolvedValue([makeModel(imageModel, 'image')]);
        mocks.options.mockResolvedValue({
            GroupRatio: { [source]: 1.5 },
            'billing_setting.billing_mode': { [imageModel]: 'tiered_expr' },
            'billing_setting.billing_expr': {
                [imageModel]: 'tier("base", p * 5 + c * 30 + cr * 1 + img * 10 + img_cr * 2)',
            },
        });
        mocks.channels.mockResolvedValue([{ id: 42, status: 1, group: source, models: imageModel }]);
        const live = await mocks.live();
        mocks.live.mockResolvedValue({
            ...live,
            'llmroute_pricing.rules': {
                version: 1,
                users: {},
                groups: {
                    [partnerUserGroup(tenantId)]: {
                        managed: true,
                        tiers: { [source]: { models: { [imageModel]: { ratio: 0.6 } } } },
                    },
                },
            },
        });
        const quote = await resolvePartnerModelPrice({ tenantId, groupKey: textGroup, model: imageModel });
        expect(quote).toMatchObject({
            policy: true,
            nativeRetailGroupRatio: 0.6,
            wholesaleRatio: 0.5,
            basePrices: expect.arrayContaining([
                expect.objectContaining({ key: 'image_input', amount: 10 }),
                expect.objectContaining({ key: 'image_cache_read', amount: 2 }),
            ]),
        });
        expect((await loadPartnerModelQuotes(tenantId)).prices.get(`${imageModel}\u0000${textGroup}`)).toMatchObject({
            billing_details: {
                mode: 'component_token',
                rates: { input: 3, output: 18, image_input: 6, image_cache_read: 1.2 },
            },
        });
    });

    it('uses the per-image group quote ahead of the shared component token price', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        vi.stubEnv('PARTNER_NATIVE_BILLING_ROUTES', '[]');
        mocks.models.mockResolvedValue([makeModel(imageModel, 'image')]);
        mocks.options.mockResolvedValue({
            GroupRatio: { [source]: 1.5 },
            'billing_setting.billing_mode': { [imageModel]: 'tiered_expr' },
            'billing_setting.billing_expr': {
                [imageModel]: 'tier("standard", p * 5 + cr * 1.25 + img * 8 + img_cr * 2 + c * 30)',
            },
            'llmroute_pricing.group_billing_expr': {
                [imageModel]: { [source]: 'tier("image", fixed(0.05)) * image_count' },
            },
        });
        mocks.channels.mockResolvedValue([{ id: 42, status: 1, group: source, models: imageModel }]);
        mocks.live.mockResolvedValue({
            ...(await mocks.live()),
            'llmroute_pricing.rules': { version: 1, users: {}, groups: {} },
        });
        const rows = await listPartnerModelPrices(tenantId, 'wholesale');
        expect(rows).toMatchObject([
            {
                model: imageModel,
                wholesale_amount_unit: 'image',
                base_prices: [{ unit: 'image', amount: 0.05 }],
            },
        ]);
        const expression = buildImageResolutionExpression([
            { resolution: '1K', price: 0.05 },
            { resolution: '2K', price: 0.06 },
            { resolution: '4K', price: 0.08 },
        ]);
        mocks.options.mockResolvedValue({
            ...(await mocks.options()),
            'llmroute_pricing.group_billing_expr': { [imageModel]: { [source]: expression } },
        });
        const args = { tenantId, groupKey: textGroup, model: imageModel };
        for (const [resolution, condition, nativeBaseRateCny] of [
            [undefined, '1k', 0.05],
            ['auto', '1k', 0.05],
            ['1536x1024', '1k', 0.05],
            ['1152x2048', '2k', 0.06],
            ['2880x2880', '4k', 0.08],
            ['3840x2160', '4k', 0.08],
        ] as const) {
            expect(await resolvePartnerModelPrice({ ...args, resolution })).toMatchObject({
                basis: 'image_resolution',
                condition,
                nativeBaseRateCny,
            });
        }
        for (const resolution of ['unknown', '1025x1024', '512x512', '3840x1024', '3840x3840', '4096x2048']) {
            expect(await resolvePartnerModelPrice({ ...args, resolution })).toBeNull();
        }
    });

    it('publishes independent exact image resolution prices on the native public group', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        vi.stubEnv('PARTNER_NATIVE_BILLING_ROUTES', '[]');
        mocks.models.mockResolvedValue([makeModel(imageModel, 'image')]);
        const cells = [
            { resolution: '1K' as const, price: 0.04 },
            { resolution: '2K' as const, price: 0.05 },
            { resolution: '4K' as const, price: 0.06 },
        ];
        mocks.options.mockResolvedValue({
            GroupRatio: { [source]: 1.5 },
            'billing_setting.billing_mode': { [imageModel]: 'tiered_expr' },
            'billing_setting.billing_expr': { [imageModel]: buildImageResolutionExpression(cells) },
        });
        mocks.channels.mockResolvedValue([{ id: 42, status: 1, group: source, models: imageModel }]);
        mocks.prices.mockResolvedValue([
            {
                group_key: textGroup,
                model: imageModel,
                condition: '2k',
                wholesale_ratio: 0.7,
                retail_ratio: 0.8,
            },
        ]);
        const live = await mocks.live();
        mocks.live.mockResolvedValue({
            ...live,
            'llmroute_pricing.rules': {
                version: 1,
                users: {},
                groups: {
                    [partnerUserGroup(tenantId)]: {
                        managed: true,
                        tiers: {
                            [source]: { models: { [imageModel]: { conditions: { '1k': 0.6, '2k': 0.8, '4k': 0.6 } } } },
                        },
                    },
                },
            },
        });
        const args = { tenantId, groupKey: textGroup, model: imageModel };
        expect(await resolvePartnerModelPrice({ ...args, resolution: '2048x2048' })).toMatchObject({
            basis: 'image_resolution',
            condition: '2k',
            nativeBaseRateCny: 0.05,
            wholesaleRatio: 0.7,
            retailRatio: 0.8,
            nativeRetailGroupRatio: 0.8,
            conditionRates: {
                '1k': { nativeRetailGroupRatio: 0.6 },
                '2k': { nativeRetailGroupRatio: 0.8 },
                '4k': { nativeRetailGroupRatio: 0.6 },
            },
        });
        expect(await resolvePartnerModelPrice({ ...args })).toBeNull();
        expect(await resolvePartnerModelPrice({ ...args, resolution: 'auto' })).toBeNull();
        expect(await loadPartnerNativePriceCells(tenantId)).toMatchObject([
            { model: imageModel, condition: '1k', policy: true, retail: 0.6 },
            { model: imageModel, condition: '2k', policy: true, retail: 0.8 },
            { model: imageModel, condition: '4k', policy: true, retail: 0.6 },
        ]);
        expect((await loadPartnerModelQuotes(tenantId)).prices.get(`${imageModel}\u0000${textGroup}`)).toMatchObject({
            billing_details: {
                mode: 'media',
                unit: 'cny_per_image',
                resolution_prices: { '1K': 0.024, '2K': 0.04, '4K': 0.036 },
            },
        });
        expect(await listPartnerModelPrices(tenantId, 'retail')).toMatchObject([
            {
                model: imageModel,
                basis: 'image_resolution',
                cells: [
                    { condition: '' },
                    { condition: '1k', route_ready: true },
                    { condition: '2k', route_ready: true },
                    { condition: '4k', route_ready: true },
                ],
            },
        ]);
        await savePartnerModelPrices(tenantId, 'wholesale', [
            { group_key: textGroup, model: imageModel, condition: '1k', price_cny_per_image: 0.02 },
        ]);
        expect(mocks.wholesaleTemplateUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({
                    condition: '1k',
                    wholesale_ratio: null,
                    wholesale_fixed_cny: 0.02,
                    wholesale_fixed_unit: 'image',
                }),
            }),
        );
    });

    it('fails closed when the public group row does not match the tier default retail', async () => {
        vi.stubEnv('PARTNER_NATIVE_BILLING_ROUTES', '[]');
        const live = await mocks.live();
        const customerRow = { ...live.GroupGroupRatio[partnerUserGroup(tenantId)] };
        for (const ratio of [0.55, 0]) {
            mocks.live.mockResolvedValue({
                ...live,
                GroupGroupRatio: {
                    ...live.GroupGroupRatio,
                    [partnerUserGroup(tenantId)]: { ...customerRow, [source]: ratio },
                },
            });
            expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
            expect((await resolvePartnerModelPrice(textArgs))?.shared).toBe(true);
        }
        delete customerRow[source];
        mocks.live.mockResolvedValue({
            ...live,
            GroupGroupRatio: { ...live.GroupGroupRatio, [partnerUserGroup(tenantId)]: customerRow },
        });
        expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
        expect((await loadPartnerModelQuotes(tenantId, { forOwner: true })).prices.size).toBe(2);
    });

    it('keeps private routes for per-model retail overrides and excludes hidden or unserved groups', async () => {
        vi.stubEnv('PARTNER_NATIVE_BILLING_ROUTES', '[]');
        mocks.prices.mockResolvedValue([{ ...modelOverride, retail_ratio: 0.55 }]);
        expect(
            (await loadPartnerNativePriceCells(tenantId)).map((cell) => [cell.model, cell.retail, cell.inherited]),
        ).toEqual([
            [textModel, 0.55, false],
            [addedTextModel, 0.6, true],
        ]);
        expect([...(await loadPartnerModelQuotes(tenantId)).prices.keys()]).toEqual([
            `${addedTextModel}\u0000${textGroup}`,
        ]);
        mocks.prices.mockResolvedValue([]);
        const live = await mocks.live();
        mocks.live.mockResolvedValue({
            ...live,
            'group_ratio_setting.group_special_usable_group': {
                [partnerUserGroup(tenantId)]: { [`-:${source}`]: '' },
            },
        });
        expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
        mocks.live.mockResolvedValue(live);
        mocks.channels.mockResolvedValue([{ id: 42, status: 1, group: billingGroup, models: textModel }]);
        expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
    });

    it('publishes the tier retail markup, not the stale group default, as the shared customer rate', async () => {
        vi.stubEnv('PARTNER_NATIVE_BILLING_ROUTES', '[]');
        mocks.groupDefaults.mockResolvedValue([{ ...defaults, retail_markup_percent: 30 }]);
        expect(await loadPartnerNativePriceCells(tenantId)).toMatchObject([
            { model: textModel, owner: 1, retail: 0.65, inherited: true, shared: true },
            { model: addedTextModel, owner: 1, retail: 0.65, inherited: true, shared: true },
        ]);
        const live = await mocks.live();
        const customerRow = live.GroupGroupRatio[partnerUserGroup(tenantId)];
        expect((await loadPartnerModelQuotes(tenantId)).prices.size).toBe(0);
        mocks.live.mockResolvedValue({
            ...live,
            GroupGroupRatio: {
                ...live.GroupGroupRatio,
                [partnerUserGroup(tenantId)]: { ...customerRow, [source]: 0.65 },
            },
        });
        expect((await loadPartnerModelQuotes(tenantId)).ratios).toEqual(
            new Map([
                [`${textModel}\u0000${textGroup}`, 0.65],
                [`${addedTextModel}\u0000${textGroup}`, 0.65],
            ]),
        );
        expect(await resolvePartnerModelPrice(textArgs)).toMatchObject({
            shared: true,
            wholesaleRatio: 0.5,
            retailRatio: 0.65,
            nativeRetailGroupRatio: 0.65,
        });
    });

    it('still publishes through a provisioned private route when one is configured', async () => {
        vi.stubEnv(
            'PARTNER_NATIVE_BILLING_ROUTES',
            JSON.stringify([{ groupKey: textGroup, model: textModel, condition: '', billingGroup, channelIds: [42] }]),
        );
        expect((await loadPartnerModelQuotes(tenantId)).ratios).toEqual(
            new Map([
                [`${textModel}\u0000${textGroup}`, 0.6],
                [`${addedTextModel}\u0000${textGroup}`, 0.6],
            ]),
        );
        expect((await loadPartnerModelQuotes(tenantId, { forOwner: true })).ratios).toEqual(
            new Map([
                [`${textModel}\u0000${textGroup}`, 0.45],
                [`${addedTextModel}\u0000${textGroup}`, 0.45],
            ]),
        );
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
        await savePartnerModelPriceChanges(tenantId, { retail: [{ ...modelOverride, ratio: null }] });
        expect(mocks.modelDelete).toHaveBeenCalledWith({ where: { tenant_id: tenantId, ...modelOverride } });
        mocks.prices.mockResolvedValue([
            { ...modelOverride, wholesale_ratio: null, retail_ratio: null, owner_ratio: null },
        ]);
        await savePartnerModelPriceChanges(tenantId, {}, groupChanges);
        expect(mocks.wholesaleGroupUpsert).toHaveBeenCalledWith(
            expect.objectContaining({ update: { wholesale_ratio: 0.58 } }),
        );
        expect(mocks.resync).toHaveBeenCalledTimes(2);
    });

    it('does not open unpriced models and disallows new group retail until a model has wholesale', async () => {
        mocks.groupDefaults.mockResolvedValue([]);
        await expect(
            savePartnerModelPriceChanges(tenantId, {}, { retail: [{ group_key: textGroup, ratio: 0.6 }] }),
        ).rejects.toThrow('分组「Text」还没有开放模型的批发价。');
        mocks.prices.mockResolvedValue([{ ...modelOverride, wholesale_ratio: 0.5 }]);
        await savePartnerModelPriceChanges(tenantId, {}, { retail: [{ group_key: textGroup, ratio: 0.6 }] });
        mocks.groupDefaults.mockResolvedValue([{ ...defaults, wholesale_ratio: null }]);
        expect(await resolvePartnerModelPrice({ ...textArgs, model: addedTextModel })).toBeNull();
    });

    it('suppresses legacy wholesale defaults while an automatic group rule is active', async () => {
        mocks.groupDefaults.mockResolvedValue([
            {
                ...defaults,
                purchase_markup_percent: 0,
                purchase_markup_ratios: [{ model: textModel, condition: '', ratio: 0.55 }],
            },
        ]);
        expect(await resolvePartnerModelPrice(textArgs)).toMatchObject({ wholesaleRatio: 0.55, retailRatio: 0.6 });
        expect(await resolvePartnerModelPrice({ ...textArgs, model: addedTextModel })).toBeNull();
        expect(await listPartnerModelGroupDefaults(tenantId)).toMatchObject([{ ...defaults }]);
        expect(await listPartnerModelGroupDefaults(tenantId, 'retail')).toMatchObject([
            { ...defaults, wholesale_ratio: null },
        ]);
    });

    it('omits stale saved defaults while keeping active group labels without model rows', async () => {
        mocks.models.mockResolvedValue([]);
        mocks.groupDefaults.mockResolvedValue([defaults, { ...defaults, group_key: 'removed-group' }]);

        expect(await listPartnerModelPrices(tenantId, 'retail')).toEqual([]);
        expect(await listPartnerModelGroupDefaults(tenantId, 'retail')).toEqual([
            { ...defaults, billing_group: source, group_name: 'Text' },
        ]);
        expect(mocks.groups.mock.calls.find(([args]) => args.where.key?.in)?.[0]?.where).toMatchObject({
            enabled: true,
            upstream_present: true,
        });
    });

    it('keeps the group name and description on standalone purchase and retail markups', async () => {
        mocks.groupDefaults.mockResolvedValue([
            {
                group_key: textGroup,
                purchase_markup_percent: new Prisma.Decimal(12.5),
                retail_markup_percent: new Prisma.Decimal(18),
            },
        ]);

        const group = { group_key: textGroup, billing_group: source, group_name: 'Text' };
        expect(await listPartnerPurchaseMarkups(tenantId)).toEqual([{ ...group, markup_percent: 12.5 }]);
        expect(await listPartnerRetailMarkups(tenantId)).toEqual([{ ...group, markup_percent: 18 }]);
    });

    it('restores the manual text group retail price when the retail markup is cleared', async () => {
        mocks.groupDefaults.mockResolvedValue([{ ...defaults, retail_markup_percent: 30 }]);
        expect(await resolvePartnerModelPrice(textArgs)).toMatchObject({ wholesaleRatio: 0.5, retailRatio: 0.65 });
        expect(await resolvePartnerModelPrice({ ...textArgs, model: imageModel })).toBeNull();
        await savePartnerModelPriceChanges(tenantId, {}, {}, [], [{ group_key: textGroup, markup_percent: null }]);
        expect(mocks.groupUpsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                update: { wholesale_ratio: 0.5, retail_ratio: 0.6, owner_ratio: 0.45, retail_markup_percent: null },
            }),
        );
        mocks.groupDefaults.mockResolvedValue([{ ...defaults, retail_markup_percent: null }]);
        expect(await resolvePartnerModelPrice(textArgs)).toMatchObject({ wholesaleRatio: 0.5, retailRatio: 0.6 });
    });
});

describe('AIGAS audio per-call pricing', () => {
    const audio = 'seed-audio-1.5';
    const identity = { group_key: 'audio', model: audio, condition: '' };
    const lookup = { tenantId, groupKey: 'audio', model: audio };
    const channel = {
        id: 56,
        status: 1,
        type: 61,
        group: 'Audio',
        models: audio,
        setting: { task_plugin_key: 'aigas-audio' },
    };

    beforeEach(() => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        mocks.groups.mockResolvedValue([{ key: 'audio', newapi_group: 'Audio', newapi_channel_ids: [56] }]);
        mocks.models.mockResolvedValue([
            {
                id: 'audio-id',
                slug: audio,
                modality: 'audio',
                display_name: audio,
                upstream_map: { audio: { upstream_model: audio, channel_id: 56 } },
            },
        ]);
        mocks.channels.mockResolvedValue([channel]);
        mocks.options.mockResolvedValue({
            GroupRatio: { Audio: 1.3 },
            'billing_setting.plugin_billing_expr': { [`aigas-audio::${audio}`]: 'tier("base", u("calls") * 1.8)' },
        });
        mocks.prices.mockResolvedValue([{ ...identity, wholesale_ratio: 1.1, retail_ratio: 1.21 }]);
    });

    it('uses the plugin call rate independently of the public multiplier', async () => {
        expect(await resolvePartnerModelPrice(lookup)).toMatchObject({
            basis: 'native',
            publicGroupRatio: 1.3,
            nativeWholesaleGroupRatio: 1.1,
            nativeRetailGroupRatio: 1.21,
            basePrices: [{ unit: 'call', amount: 1.8 }],
            channelIds: [56],
        });
    });

    it.each([2.178, 2.5])('preserves partner call amounts after setting public unit price to %s', async (amount) => {
        mocks.groups.mockResolvedValue([
            {
                key: 'audio',
                newapi_group: 'Audio',
                newapi_channel_ids: [56],
                partner_call_base_cny: new Prisma.Decimal(1.8),
            },
        ]);
        mocks.options.mockResolvedValue({
            GroupRatio: { Audio: 1 },
            'billing_setting.plugin_billing_expr': {
                [`aigas-audio::${audio}`]: `tier("base", u("calls") * ${amount})`,
            },
        });
        const quote = await resolvePartnerModelPrice(lookup);
        expect(quote).toMatchObject({
            basePrices: [{ unit: 'call', amount: 1.8 }],
            wholesaleRatio: 1.1,
            retailRatio: 1.21,
        });
        expect(Math.round(quote!.nativeWholesaleGroupRatio * amount * 500000)).toBe(990000);
        expect(Math.round(quote!.nativeRetailGroupRatio * amount * 500000)).toBe(1089000);
        expect(await loadPartnerNativePriceCells(tenantId)).toMatchObject([
            { owner: quote!.nativeWholesaleGroupRatio, retail: quote!.nativeRetailGroupRatio },
        ]);
    });

    it('rejects seconds and stale global prices on an audio channel', async () => {
        mocks.options.mockResolvedValue({
            GroupRatio: { Audio: 1 },
            ModelPrice: { [audio]: 1 },
            'billing_setting.plugin_billing_expr': { [`aigas-audio::${audio}`]: 'tier("base", u("seconds") * 1.8)' },
        });
        expect(await resolvePartnerModelPrice(lookup)).toBeNull();
    });

    it('requires an audio plugin on the mapped channel', async () => {
        mocks.channels.mockResolvedValue([{ ...channel, setting: { task_plugin_key: 'aigas-seedance' } }]);
        expect(await resolvePartnerModelPrice(lookup)).toBeNull();
    });
});
