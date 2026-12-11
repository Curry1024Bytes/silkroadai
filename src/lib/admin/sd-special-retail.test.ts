import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NewApiSyncSource } from './newapi-sync-source';
import type { NewApiModelPricingConfig } from '@/lib/newapi/client';

const { listSource, getPricing, patchPricing } = vi.hoisted(() => ({
    listSource: vi.fn(),
    getPricing: vi.fn(),
    patchPricing: vi.fn(),
}));

vi.mock('./newapi-sync-source', () => ({ readNewApiSyncSource: listSource }));
vi.mock('@/lib/newapi/client', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/newapi/client')>()),
    getModelPricingConfigs: getPricing,
    patchModelPricingConfigs: patchPricing,
}));
vi.mock('@/lib/newapi/quota-units', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/newapi/quota-units')>()),
    USD_TO_CNY_RATE: 1,
}));

import { loadSdSpecialRetail, loadWanRetail, saveSdSpecialRetail, saveWanRetail } from './sd-special-retail';
import { NewApiError } from '@/lib/newapi/client';

const group = 'SD特惠';
const sku = 'sd-2.5-720P';
const otherSku = 'sd-2.5-4k';
const plugin = 'aigas-seedance';
const priceOption = 'billing_setting.plugin_billing_expr';
const expression = (amount: number) => `tier("base", u("seconds") * ${amount})`;

let source: NewApiSyncSource;
let pricing: NewApiModelPricingConfig;
beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('PORTAL_SD_EXPANDED_MODELS_ENABLED', 'false');
    source = {
        channels: [{ id: 21, name: 'AIGAS', status: 1, groups: [group], models: [sku], taskPluginKey: plugin }],
        groups: { [group]: group },
        prices: { groupRatio: { [group]: 2 }, modelRatio: {}, completionRatio: {}, modelPrice: {} },
    };
    pricing = {
        model_name: sku,
        version: 'native-v1',
        pricing: {
            ModelPrice: 2,
            [priceOption]: { [plugin]: expression(0.5), other: expression(0.6) },
        },
        plugin_variants: [
            { plugin_key: plugin, usage_schema: { seconds: { type: 'number', unit: 'second' } }, compatible: true },
        ],
    };
    listSource.mockImplementation(async () => source);
    getPricing.mockImplementation(async (names: string[]) =>
        names.map((name) => (name === sku ? pricing : { model_name: name, version: 'empty', pricing: {} })),
    );
});

afterEach(() => vi.unstubAllEnvs());

describe('SD retail prices from native new-api', () => {
    it('reports a verified channel and price, with unprovisioned SKUs visible as unavailable', async () => {
        const [active, missing] = await loadSdSpecialRetail(group, [sku, otherSku]);
        expect(active).toMatchObject({ ready: true, price_cny_per_second: 1, coefficient: 0.5, channel_id: 21 });
        expect(active.version).toEqual(expect.any(String));
        expect(missing).toMatchObject({ ready: false, version: null, channel_id: null });
    });

    it('stages a declared new SKU for pricing while leaving the channel model list untouched', async () => {
        let unbound: NewApiModelPricingConfig = {
            model_name: otherSku,
            version: 'empty',
            pricing: {},
            plugin_variants: [
                {
                    plugin_key: plugin,
                    usage_schema: { seconds: { type: 'number', unit: 'second' } },
                    compatible: false,
                },
            ],
        };
        getPricing.mockImplementation(async (names: string[]) => names.map(() => unbound));
        const [before] = await loadSdSpecialRetail(group, [otherSku]);
        expect(before).toMatchObject({
            ready: true,
            price_cny_per_second: null,
            channel_id: 21,
            version: expect.any(String),
        });
        patchPricing.mockImplementationOnce(async ([change]) => {
            expect(change).toEqual({
                model_name: otherSku,
                expected_version: 'empty',
                pricing: { [priceOption]: { [plugin]: expression(1.25) } },
            });
            unbound = {
                ...unbound,
                pricing: change.pricing,
                version: 'saved',
                plugin_variants: unbound.plugin_variants!.map((entry) => ({ ...entry, compatible: true })),
            };
        });
        const [after] = await saveSdSpecialRetail(group, [
            { sku: otherSku, expected_version: before.version!, price_cny_per_second: 2.5 },
        ]);
        expect(after).toMatchObject({ ready: true, price_cny_per_second: 2.5, channel_id: 21 });
        expect(source.channels[0].models).toEqual([sku]);
    });

    it('only stages the four agreed SKUs on one verified SD source while expansion is off', async () => {
        const planned = ['sd-2-vip-1080', 'sd-2-vip-4k', 'sd-2.5-1080P-novideo', 'sd-2.5-4k'];
        const variants = [
            { plugin_key: plugin, usage_schema: { seconds: { type: 'number', unit: 'second' } }, compatible: false },
        ];
        getPricing.mockImplementation(async (names: string[]) =>
            names.map((name) => ({ model_name: name, version: 'empty', pricing: {}, plugin_variants: variants })),
        );
        expect((await loadSdSpecialRetail(group, planned)).every((row) => row.ready && row.channel_id === 21)).toBe(
            true,
        );
        expect((await loadSdSpecialRetail(group, ['sd-2.5-官方版-480p']))[0].ready).toBe(false);
        const original = source.channels[0];
        for (const channels of [
            [{ ...original, status: 2 }],
            [{ ...original, groups: ['other', group] }],
            [{ ...original, models: ['unrelated'] }],
            [{ ...original, taskPluginKey: 'llmroute_partner_aigas' }],
            [original, { ...original, id: 22 }],
            [original, { ...original, id: 22, groups: ['other'], models: [otherSku] }],
        ]) {
            source.channels = channels;
            expect((await loadSdSpecialRetail(group, [otherSku]))[0].ready).toBe(false);
        }
        source.channels = [original];
        vi.stubEnv('PORTAL_SD_EXPANDED_MODELS_ENABLED', 'true');
        expect((await loadSdSpecialRetail(group, [otherSku]))[0].ready).toBe(false);
    });

    it('rejects an edit if a staged SKU was attached to its channel after reading the draft', async () => {
        getPricing.mockResolvedValue([
            {
                model_name: otherSku,
                version: 'empty',
                pricing: {},
                plugin_variants: [
                    {
                        plugin_key: plugin,
                        usage_schema: { seconds: { type: 'number', unit: 'second' } },
                        compatible: false,
                    },
                ],
            },
        ]);
        const [before] = await loadSdSpecialRetail(group, [otherSku]);
        source.channels[0].models.push(otherSku);
        await expect(
            saveSdSpecialRetail(group, [
                { sku: otherSku, expected_version: before.version!, price_cny_per_second: 2.5 },
            ]),
        ).rejects.toMatchObject({ code: 'sd_retail_stale' });
        expect(patchPricing).not.toHaveBeenCalled();
    });

    it('rejects other public groups, scheduled discounts and unsupported runtime schemas', async () => {
        const original = source.channels[0];
        source.channels[0] = { ...original, groups: [group, 'pp-demo'] };
        await expect(loadSdSpecialRetail(group, [sku])).resolves.toMatchObject([{ ready: false, version: null }]);

        source.channels[0] = original;
        source.prices.scheduledDiscount = { [sku]: { enabled: true } };
        await expect(loadSdSpecialRetail(group, [sku])).resolves.toMatchObject([{ ready: false, version: null }]);

        source.prices.scheduledDiscount = undefined;
        pricing.plugin_variants = undefined;
        await expect(loadSdSpecialRetail(group, [sku])).resolves.toMatchObject([{ ready: false, version: null }]);
    });

    it('permits an initial price only if the active plugin declares the SKU and seconds', async () => {
        pricing.pricing = {};
        pricing.plugin_variants![0].compatible = false;
        await expect(loadSdSpecialRetail(group, [sku])).resolves.toMatchObject([
            { ready: true, price_cny_per_second: null, coefficient: null, version: expect.any(String) },
        ]);
    });

    it('writes one full draft preserving other plugins and verifies it after an uncertain transport result', async () => {
        const [before] = await loadSdSpecialRetail(group, [sku]);
        patchPricing.mockImplementationOnce(async ([change]) => {
            expect(change).toEqual({
                model_name: sku,
                expected_version: 'native-v1',
                pricing: {
                    ModelPrice: 2,
                    [priceOption]: { [plugin]: expression(0.75), other: expression(0.6) },
                },
            });
            pricing = { ...pricing, pricing: change.pricing, version: 'native-v2' };
            throw new NewApiError(504, 'PATCH model pricing', null, 'Timeout');
        });
        const [after] = await saveSdSpecialRetail(group, [
            { sku, expected_version: before.version!, price_cny_per_second: 1.5 },
        ]);
        expect(after).toMatchObject({ ready: true, price_cny_per_second: 1.5, coefficient: 0.75 });
        expect(after.version).not.toBe(before.version);
        expect(patchPricing).toHaveBeenCalledTimes(1);
    });

    it('fails safely when a readback cannot verify the new draft or a routing version changed', async () => {
        const [before] = await loadSdSpecialRetail(group, [sku]);
        const change = { sku, expected_version: before.version!, price_cny_per_second: 1.5 };
        patchPricing.mockResolvedValueOnce(undefined);
        await expect(saveSdSpecialRetail(group, [change])).rejects.toMatchObject({ code: 'sd_retail_unconfirmed' });
        expect(patchPricing).toHaveBeenCalledTimes(1);

        source.prices.groupRatio = { [group]: 3 };
        await expect(saveSdSpecialRetail(group, [change])).rejects.toMatchObject({ code: 'sd_retail_stale' });
        expect(patchPricing).toHaveBeenCalledTimes(1);
    });
});

describe('Wan 3.0 native per-second publication', () => {
    const wan = 'wan3.0-480p-官方版';
    const wanGroup = 'Wan 3.0';
    const wanPlugin = 'aigas-wan';
    beforeEach(() => {
        source.channels = [
            { id: 28, name: 'Wan', status: 1, groups: [wanGroup], models: [wan], taskPluginKey: wanPlugin },
        ];
        source.prices.groupRatio = { [wanGroup]: 1 };
        pricing = {
            model_name: wan,
            version: 'wan-v1',
            pricing: { [priceOption]: { [wanPlugin]: expression(0.24), other: expression(0.6) } },
            plugin_variants: [
                {
                    plugin_key: wanPlugin,
                    usage_schema: { seconds: { type: 'number', unit: 'second' } },
                    compatible: true,
                },
            ],
        };
        getPricing.mockImplementation(async () => [pricing]);
    });
    it('publishes CNY/second through only the verified Wan plugin with exact readback', async () => {
        const [before] = await loadWanRetail(wanGroup, [wan]);
        expect(before).toMatchObject({ ready: true, channel_id: 28, price_cny_per_second: 0.24 });
        patchPricing.mockImplementationOnce(async ([change]) => {
            expect(change).toMatchObject({
                model_name: wan,
                expected_version: 'wan-v1',
                pricing: {
                    [priceOption]: { [wanPlugin]: expression(0.23), other: expression(0.6) },
                },
            });
            pricing = { ...pricing, version: 'wan-v2', pricing: change.pricing };
        });
        const [after] = await saveWanRetail(wanGroup, [
            { sku: wan, expected_version: before.version!, price_cny_per_second: 0.23 },
        ]);
        expect(after).toMatchObject({ ready: true, price_cny_per_second: 0.23 });
    });
    it('rejects a shared plugin formula before publishing a group-specific amount', async () => {
        const [before] = await loadWanRetail(wanGroup, [wan]);
        source.channels[0].groups.push('another-group');
        await expect(
            saveWanRetail(wanGroup, [{ sku: wan, expected_version: before.version!, price_cny_per_second: 0.23 }]),
        ).rejects.toMatchObject({ code: 'sd_retail_not_ready' });
        expect(patchPricing).not.toHaveBeenCalled();
    });
});
