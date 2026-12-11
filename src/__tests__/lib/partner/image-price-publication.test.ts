import type { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    resync: vi.fn(),
    models: vi.fn(),
    groups: vi.fn(),
    defaults: vi.fn(),
    manual: vi.fn(),
    templateDefaults: vi.fn(),
    templateModels: vi.fn(),
    tierPartners: vi.fn(),
    costs: vi.fn(),
    fixedCosts: vi.fn(),
    guardTenant: vi.fn(),
    unsettled: vi.fn(),
    updateMarkup: vi.fn(),
    updateTemplateMarkup: vi.fn(),
}));

vi.mock('@/lib/partner/pricing-sync', () => ({ resyncPartnerPricing: mocks.resync }));
vi.mock('@/lib/db', () => ({ prisma: {} }));
vi.mock('@/lib/newapi/quota-units', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/newapi/quota-units')>()),
    USD_TO_CNY_RATE: 1,
}));

import { type ImageResolutionBasePrice } from '@/lib/admin/pricing-simple-core';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import {
    finishPartnerImagePricePublication,
    stagePartnerImagePricePublication,
} from '@/lib/partner/image-price-publication';

const modelName = 'img-2.6';
const tenant = '11111111-1111-1111-1111-111111111111';
const manualTenant = '22222222-2222-2222-2222-222222222222';
const tier = 'image';
const base: ImageResolutionBasePrice = {
    mode: 'image_resolution',
    cells: [
        { resolution: '1K', price: 0.04 },
        { resolution: '2K', price: 0.05 },
        { resolution: '4K', price: 0.06 },
    ],
    fallbackResolution: '4K',
};
const tx = {
    catalogModel: { findMany: mocks.models },
    channelGroup: { findMany: mocks.groups },
    partnerModelPrice: { findMany: mocks.manual },
    partnerModelGroupDefault: { findMany: mocks.defaults },
    partnerWholesaleTierModelPrice: { findMany: mocks.templateModels },
    partnerWholesaleTierGroupDefault: { findMany: mocks.templateDefaults, update: mocks.updateTemplateMarkup },
    pricingCostRule: { findMany: mocks.costs },
    platformMediaPricingRule: { findMany: mocks.fixedCosts },
    tenant: { updateMany: mocks.guardTenant, findMany: mocks.tierPartners },
    partnerRequest: { findFirst: mocks.unsettled },
} as unknown as Prisma.TransactionClient;

beforeEach(() => {
    vi.resetAllMocks();
    mocks.models.mockResolvedValue([
        {
            id: 'catalog-model',
            slug: modelName,
            display_name: modelName,
            modality: 'image',
            enabled: false,
            pricing_draft: true,
            archived: false,
            tenant_id: PLATFORM_TENANT_ID,
            upstream_map: {},
            pending_upstream_map: { [tier]: { channel_id: 29, upstream_model: modelName } },
        },
    ]);
    mocks.groups.mockResolvedValue([
        {
            key: tier,
            tenant_id: PLATFORM_TENANT_ID,
            display_name: 'Images',
            enabled: true,
            is_default: true,
            newapi_group: 'image-public',
            newapi_channel_ids: [29],
            tier_level: 1,
        },
    ]);
    mocks.manual.mockResolvedValue([{ tenant_id: manualTenant, group_key: tier, condition: '1k', retail_ratio: null }]);
    mocks.defaults.mockResolvedValue([
        {
            tenant_id: tenant,
            group_key: tier,
            retail_ratio: null,
            retail_markup_percent: null,
        },
    ]);
    mocks.templateDefaults.mockResolvedValue([
        {
            tier: 'A',
            group_key: tier,
            wholesale_ratio: null,
            purchase_markup_percent: 20,
            purchase_markup_ratios: [
                { model: modelName, condition: '', ratio: 0.7 },
                { model: 'unrelated', condition: '', ratio: 0.8 },
            ],
        },
    ]);
    mocks.templateModels.mockResolvedValue([]);
    mocks.tierPartners.mockResolvedValue([{ id: tenant, partner_wholesale_tier: 'A' }]);
    mocks.costs.mockResolvedValue([
        {
            model_id: 'catalog-model',
            tier,
            channel_id: 29,
            upstream_model: modelName,
            config: {
                version: 1,
                basis: 'image',
                currency: 'cny',
                credits_per_cny: 1,
                upstream_multiplier: 1,
                markup_percent: 0,
                source_note: '',
                token_rates: { input: null, output: null, cache_read: null, cache_write: null },
                variants: base.cells.map((cell, index) => ({
                    key: cell.resolution.toLowerCase(),
                    label: cell.resolution,
                    resolution: cell.resolution,
                    audio: 'any',
                    reference_video: 'any',
                    price: [0.025, 0.03, 0.04][index],
                    minimum_units: 1,
                    step_units: 1,
                })),
            },
        },
    ]);
    mocks.fixedCosts.mockResolvedValue([]);
    mocks.guardTenant.mockResolvedValue({ count: 1 });
    mocks.unsettled.mockResolvedValue(null);
    mocks.updateTemplateMarkup.mockResolvedValue({});
});

describe('image publication and partner price synchronization', () => {
    it('stages tenant locks and recalculates only the target model from recorded procurement', async () => {
        expect(await stagePartnerImagePricePublication(tx, modelName, base)).toEqual([tenant, manualTenant]);
        for (const id of [tenant, manualTenant])
            expect(mocks.guardTenant).toHaveBeenCalledWith({
                where: { id, partner_price_sync_pending: false },
                data: { partner_price_sync_pending: true, price_revision: { increment: 1 } },
            });
        expect(mocks.updateTemplateMarkup).toHaveBeenCalledOnce();
        expect(mocks.updateTemplateMarkup).toHaveBeenCalledWith({
            where: { tier_group_key: { tier: 'A', group_key: tier } },
            data: {
                purchase_markup_ratios: [
                    { model: modelName, condition: '1k', ratio: 0.75 },
                    { model: modelName, condition: '2k', ratio: 0.72 },
                    { model: modelName, condition: '4k', ratio: 0.8 },
                    { model: 'unrelated', condition: '', ratio: 0.8 },
                ],
            },
        });
    });

    it('uses the unified procurement override even when the higher legacy cost would reject publication', async () => {
        mocks.fixedCosts.mockResolvedValue([
            {
                model_id: 'catalog-model',
                tier,
                channel_id: 29,
                upstream_model: modelName,
                condition: '1k',
                unit: 'image',
                purchase_fixed_cny: 0.01,
            },
        ]);
        mocks.manual.mockResolvedValue([
            { tenant_id: tenant, group_key: tier, condition: '1k', retail_fixed_cny: 0.02, retail_fixed_unit: 'image' },
        ]);
        await stagePartnerImagePricePublication(tx, modelName, base);
        expect(mocks.updateTemplateMarkup).toHaveBeenCalledWith(
            expect.objectContaining({
                data: {
                    purchase_markup_ratios: expect.arrayContaining([{ model: modelName, condition: '1k', ratio: 0.3 }]),
                },
            }),
        );
    });

    it('uses the simultaneous proposed procurement value, including explicit clearance to the legacy price', async () => {
        mocks.fixedCosts.mockResolvedValue([
            {
                model_id: 'catalog-model',
                tier,
                channel_id: 29,
                upstream_model: modelName,
                condition: '1k',
                unit: 'image',
                purchase_fixed_cny: 0.01,
            },
        ]);
        mocks.manual.mockResolvedValue([
            { tenant_id: tenant, group_key: tier, condition: '1k', retail_fixed_cny: 0.02, retail_fixed_unit: 'image' },
        ]);
        await stagePartnerImagePricePublication(tx, modelName, base, undefined, {
            tier,
            amounts: new Map([['1k', 0.005]]),
        });
        expect(mocks.updateTemplateMarkup).toHaveBeenCalledWith(
            expect.objectContaining({
                data: {
                    purchase_markup_ratios: expect.arrayContaining([
                        { model: modelName, condition: '1k', ratio: 0.15 },
                    ]),
                },
            }),
        );
        mocks.updateTemplateMarkup.mockClear();
        await expect(
            stagePartnerImagePricePublication(tx, modelName, base, undefined, {
                tier,
                amounts: new Map([['1k', null]]),
            }),
        ).rejects.toMatchObject({ code: 'partner_retail_below_wholesale' });
        expect(mocks.updateTemplateMarkup).not.toHaveBeenCalled();
        await expect(
            stagePartnerImagePricePublication(tx, modelName, base, undefined, {
                tier,
                amounts: new Map([['1k', 0.03]]),
            }),
        ).rejects.toMatchObject({ code: 'partner_retail_below_wholesale' });
        expect(mocks.updateTemplateMarkup).not.toHaveBeenCalled();
    });

    it('uses a verified media procurement cost without any legacy quote and ignores a stale channel rule', async () => {
        mocks.costs.mockResolvedValue([]);
        mocks.fixedCosts.mockResolvedValue([
            {
                model_id: 'catalog-model',
                tier,
                channel_id: 29,
                upstream_model: modelName,
                condition: '1k',
                unit: 'image',
                purchase_fixed_cny: 0.01,
            },
            {
                model_id: 'catalog-model',
                tier,
                channel_id: 31,
                upstream_model: modelName,
                condition: '2k',
                unit: 'image',
                purchase_fixed_cny: 0.01,
            },
        ]);
        await stagePartnerImagePricePublication(tx, modelName, base);
        expect(mocks.updateTemplateMarkup).toHaveBeenCalledWith(
            expect.objectContaining({
                data: {
                    purchase_markup_ratios: [
                        { model: modelName, condition: '1k', ratio: 0.3 },
                        { model: 'unrelated', condition: '', ratio: 0.8 },
                    ],
                },
            }),
        );
    });

    it('does not invent costs for a changed channel and drops obsolete target pricing', async () => {
        const [rule] = await mocks.costs();
        mocks.costs.mockResolvedValue([{ ...rule, channel_id: 31 }]);
        await stagePartnerImagePricePublication(tx, modelName, base);
        expect(mocks.updateTemplateMarkup).toHaveBeenCalledWith(
            expect.objectContaining({
                data: { purchase_markup_ratios: [{ model: 'unrelated', condition: '', ratio: 0.8 }] },
            }),
        );
    });

    it('rejects an unsettled partner invocation before staging new price rows', async () => {
        mocks.unsettled.mockResolvedValue({ id: 'pending-request' });
        await expect(stagePartnerImagePricePublication(tx, modelName, base)).rejects.toMatchObject({ status: 409 });
        expect(mocks.updateTemplateMarkup).not.toHaveBeenCalled();
    });

    it('gates partners that only inherit a configured tier template', async () => {
        mocks.defaults.mockResolvedValue([]);
        mocks.manual.mockResolvedValue([]);
        mocks.tierPartners.mockResolvedValue([
            { id: tenant, partner_wholesale_tier: 'A' },
            { id: manualTenant, partner_wholesale_tier: 'A' },
        ]);

        expect(await stagePartnerImagePricePublication(tx, modelName, base)).toEqual([tenant, manualTenant]);
        expect(mocks.guardTenant).toHaveBeenCalledTimes(2);
        expect(mocks.updateTemplateMarkup).toHaveBeenCalledOnce();
    });

    it('rejects a procurement refresh that would put a partner retail rate below wholesale', async () => {
        mocks.manual.mockResolvedValue([{ tenant_id: tenant, group_key: tier, condition: '1k', retail_ratio: 0.7 }]);

        await expect(stagePartnerImagePricePublication(tx, modelName, base)).rejects.toMatchObject({
            code: 'partner_retail_below_wholesale',
            status: 409,
        });
        expect(mocks.updateTemplateMarkup).not.toHaveBeenCalled();
    });

    it('checks a fixed yuan-per-image override against the new native base before publishing', async () => {
        mocks.templateModels.mockResolvedValue([
            {
                tier: 'A',
                group_key: tier,
                condition: '1k',
                wholesale_ratio: null,
                wholesale_fixed_cny: 0.038,
                wholesale_fixed_unit: 'image',
            },
        ]);
        mocks.manual.mockResolvedValue([{ tenant_id: tenant, group_key: tier, condition: '1k', retail_ratio: 0.8 }]);
        await expect(stagePartnerImagePricePublication(tx, modelName, base)).rejects.toMatchObject({
            code: 'partner_retail_below_wholesale',
            status: 409,
        });
        expect(mocks.updateTemplateMarkup).not.toHaveBeenCalled();
    });

    it('rejects publication if a fixed image retail price is below the new wholesale price', async () => {
        mocks.templateModels.mockResolvedValue([
            {
                tier: 'A',
                group_key: tier,
                condition: '1k',
                wholesale_ratio: null,
                wholesale_fixed_cny: 0.038,
                wholesale_fixed_unit: 'image',
            },
        ]);
        mocks.manual.mockResolvedValue([
            {
                tenant_id: tenant,
                group_key: tier,
                condition: '',
                retail_ratio: null,
                retail_fixed_cny: 0.035,
                retail_fixed_unit: 'image',
            },
        ]);
        await expect(stagePartnerImagePricePublication(tx, modelName, base)).rejects.toMatchObject({
            code: 'partner_retail_below_wholesale',
            status: 409,
        });
        expect(mocks.updateTemplateMarkup).not.toHaveBeenCalled();
    });

    it('reports failed native reconciliation and still processes remaining tenants', async () => {
        mocks.resync.mockRejectedValueOnce(new Error('temporary failure')).mockResolvedValueOnce(true);
        expect(await finishPartnerImagePricePublication([tenant, manualTenant])).toEqual([tenant]);
        expect(mocks.resync).toHaveBeenCalledTimes(2);
    });
});
