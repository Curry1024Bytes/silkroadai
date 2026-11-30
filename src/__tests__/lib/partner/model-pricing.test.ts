import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    groups: vi.fn(),
    models: vi.fn(),
    prices: vi.fn(),
    upsert: vi.fn(),
    options: vi.fn(),
    resync: vi.fn(),
}));

vi.mock('@/lib/db', () => {
    const db = {
        channelGroup: { findMany: mocks.groups },
        catalogModel: { findMany: mocks.models },
        customerOfficialReference: { findMany: async () => [] },
        pricingCostRule: { findMany: async () => [] },
        partnerModelPrice: { findMany: mocks.prices, upsert: mocks.upsert },
        partnerRequest: { findFirst: async () => null },
        tenant: { update: async () => undefined },
    };
    return { prisma: { ...db, $transaction: (work: (tx: typeof db) => Promise<unknown>) => work(db) } };
});
vi.mock('@/lib/admin/pricing-publish-lock', () => ({
    assertPricingCatalogWritable: async () => undefined,
    PricingPublishError: class extends Error {},
}));
vi.mock('@/lib/newapi/client', () => ({ getPricingPublishOptions: mocks.options }));
vi.mock('@/lib/newapi/quota-units', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/newapi/quota-units')>()),
    USD_TO_CNY_RATE: 1,
}));
vi.mock('@/lib/partner/pricing-sync', () => ({ resyncPartnerPricing: mocks.resync }));

import {
    loadPartnerNativePriceCells,
    resolvePartnerModelPrice,
    savePartnerModelPriceChanges,
    savePartnerModelPrices,
} from '@/lib/partner/model-pricing';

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
});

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
