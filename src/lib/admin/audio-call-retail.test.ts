import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NewApiModelPricingConfig } from '@/lib/newapi/client';
import { NewApiError } from '@/lib/newapi/client';
import { loadAudioCallRetail, saveAudioCallRetail } from './audio-call-retail';

const { readSource, readPricing, patch } = vi.hoisted(() => ({
    readSource: vi.fn(),
    readPricing: vi.fn(),
    patch: vi.fn(),
}));
vi.mock('./newapi-sync-source', () => ({ readNewApiSyncSource: readSource }));
vi.mock('@/lib/newapi/client', async (load) => ({
    ...(await load<typeof import('@/lib/newapi/client')>()),
    getModelPricingConfigs: readPricing,
    patchModelPricingConfigs: patch,
}));
vi.mock('@/lib/newapi/quota-units', async (load) => ({
    ...(await load<typeof import('@/lib/newapi/quota-units')>()),
    USD_TO_CNY_RATE: 1,
    cnyToQuota: (value: number) => Math.round(value * 500000),
    quotaToCny: (value: number) => value / 500000,
}));
const group = 'Audio';
const name = 'seed-audio-1.5';
const plugin = 'aigas-audio';
const option = 'billing_setting.plugin_billing_expr';
const channel = { id: 55, status: 1, groups: [group], models: [name], taskPluginKey: plugin };
let config: NewApiModelPricingConfig;
const read = () => loadAudioCallRetail(group, 55);
const save = (version: string, price = 2.4) => saveAudioCallRetail(group, 55, version, price);
beforeEach(() => {
    vi.resetAllMocks();
    config = {
        model_name: name,
        version: 'v1',
        pricing: { ModelPrice: 99, [option]: { [plugin]: 'tier("base", u("calls") * 2.178)', other: 'unchanged' } },
        plugin_variants: [
            { plugin_key: plugin, usage_schema: { calls: { type: 'number', unit: 'count' } }, compatible: true },
        ],
    };
    readSource.mockImplementation(async () => ({
        channels: [channel],
        prices: {
            groupRatio: { [group]: 1 },
            pluginBillingExpr: { [`${plugin}::${name}`]: (config.pricing[option] as Record<string, string>)[plugin] },
        },
    }));
    readPricing.mockImplementation(async () => [config]);
});
describe('dedicated Seed Audio call pricing', () => {
    it('preserves the rest of the draft and verifies a committed change after a timeout', async () => {
        const before = await read();
        expect(before.price).toBe(2.178);
        patch.mockImplementationOnce(async ([change]) => {
            config = { ...config, version: 'v2', pricing: change.pricing };
            throw new Error('timeout');
        });
        await save(before.version);
        expect(patch).toHaveBeenCalledExactlyOnceWith([
            {
                model_name: name,
                expected_version: 'v1',
                pricing: {
                    ModelPrice: 99,
                    [option]: { [plugin]: 'tier("base", u("calls") * 2.4)', other: 'unchanged' },
                },
            },
        ]);
        expect((await read()).price).toBe(2.4);
        await expect(save(before.version)).rejects.toMatchObject({ code: 'audio_price_stale' });
        expect(patch).toHaveBeenCalledTimes(1);
    });
    it('rejects stale drafts, unverifiable writes and fractional quota', async () => {
        const { version } = await read();
        await expect(save(version, 0.00000001)).rejects.toMatchObject({ code: 'audio_price_precision' });
        expect(patch).not.toHaveBeenCalled();
        patch.mockRejectedValueOnce(new NewApiError(409, 'PATCH', null, 'changed'));
        await expect(save(version)).rejects.toMatchObject({ code: 'audio_price_stale' });
        await expect(save(version)).rejects.toMatchObject({ code: 'audio_price_unconfirmed' });
    });
    it('fails closed on a shared plugin, another group, non-unit ratio, discount or unsupported formula', async () => {
        const { version } = await read();
        const source = await readSource();
        for (const changed of [
            { ...source, channels: [channel, { ...channel, id: 56 }] },
            { ...source, channels: [{ ...channel, groups: [group, 'other'] }] },
            { ...source, channels: [{ ...channel, taskPluginKey: 'other' }] },
            { ...source, prices: { ...source.prices, groupRatio: { [group]: 1.21 } } },
            { ...source, prices: { ...source.prices, scheduledDiscount: { [name]: { enabled: true } } } },
        ]) {
            readSource.mockResolvedValueOnce(changed);
            await expect(save(version)).rejects.toThrow();
        }
        config.plugin_variants![0].stale = true;
        await expect(save(version)).rejects.toThrow();
        config.plugin_variants![0].stale = false;
        config.pricing[option] = { [plugin]: 'tier("base", u("seconds") * 1.8)' };
        await expect(save(version)).rejects.toThrow();
        expect(patch).not.toHaveBeenCalled();
    });
});
