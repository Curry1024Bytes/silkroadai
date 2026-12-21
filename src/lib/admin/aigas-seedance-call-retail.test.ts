import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NewApiModelPricingConfig } from '@/lib/newapi/client';
import { NewApiError } from '@/lib/newapi/client';
import { AIGAS_SEEDANCE_CALL_MODELS, AIGAS_SEEDANCE_CALL_PLUGIN_KEY as plugin } from '@/lib/aigas-seedance-call';
import { loadAigasSeedanceCallRetail, saveAigasSeedanceCallRetail } from './aigas-seedance-call-retail';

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
    cnyToQuota: (value: number) => Math.round(value * 500_000),
    quotaToCny: (value: number) => value / 500_000,
}));

const group = 'SD特惠-按次';
const option = 'billing_setting.plugin_billing_expr';
const sku = AIGAS_SEEDANCE_CALL_MODELS[0];
const allModels = [...AIGAS_SEEDANCE_CALL_MODELS];
const channel = { id: 77, status: 1, groups: [group], models: allModels, taskPluginKey: plugin };
let configs: NewApiModelPricingConfig[];

function configFor(model: (typeof AIGAS_SEEDANCE_CALL_MODELS)[number]): NewApiModelPricingConfig {
    return {
        model_name: model,
        version: `v-${model}`,
        pricing: { ModelPrice: 99, [option]: { [plugin]: 'tier("base", u("calls") * 2.25)', other: 'keep' } },
        plugin_variants: [
            {
                plugin_key: plugin,
                usage_schema: { calls: { type: 'number', unit: 'count' } },
                effective: 'tier("base", u("calls") * 2.25)',
                compatible: true,
            },
        ],
    };
}

function source(overrides: Record<string, unknown> = {}) {
    const runtime = Object.fromEntries(
        configs.map((config) => [
            `${plugin}::${config.model_name}`,
            (config.pricing[option] as Record<string, string> | undefined)?.[plugin],
        ]),
    );
    return {
        groups: { [group]: group },
        channels: [channel],
        prices: {
            groupRatio: { [group]: 1 },
            pluginBillingExpr: runtime,
            ...overrides,
        },
    };
}

const read = () => loadAigasSeedanceCallRetail(group, [sku]);
const intent = vi.fn();
const save = (version: string, price = 2.4) => saveAigasSeedanceCallRetail(group, sku, version, price, intent);

beforeEach(() => {
    vi.resetAllMocks();
    configs = [configFor(sku)];
    readSource.mockImplementation(async () => source());
    readPricing.mockImplementation(async () => configs);
});

describe('dedicated Seedance per-request retail pricing', () => {
    it('loads a verified fixed-call price and preserves unrelated config on save', async () => {
        const [before] = await read();
        expect(before).toMatchObject({ sku, ready: true, price: 2.25, channel_id: 77 });
        const expectedVersion = configs[0].version;
        patch.mockImplementationOnce(async ([change]) => {
            configs = [{ ...configs[0], version: 'v-next', pricing: change.pricing }];
            configs[0].plugin_variants![0].effective = change.pricing[option][plugin];
        });
        await save(before.version!);
        expect(patch).toHaveBeenCalledExactlyOnceWith([
            {
                model_name: sku,
                expected_version: expectedVersion,
                pricing: {
                    ModelPrice: 99,
                    [option]: { [plugin]: 'tier("base", u("calls") * 2.4)', other: 'keep' },
                },
            },
        ]);
        expect((await read())[0]).toMatchObject({ ready: true, price: 2.4 });
    });

    it('fails closed for shared routes, wrong groups, multiplier, draft mismatch, or incompatible usage', async () => {
        const [{ version }] = await read();
        const current = await readSource();
        for (const changed of [
            { ...current, channels: [channel, { ...channel, id: 78 }] },
            { ...current, channels: [{ ...channel, conflictsWithSeedanceCall: true }] },
            { ...current, channels: [channel, { ...channel, id: 78, models: ['other'], taskPluginKey: 'other' }] },
            { ...current, channels: [{ ...channel, groups: [group, 'other'] }] },
            { ...current, prices: { ...current.prices, groupRatio: { [group]: 1.2 } } },
            {
                ...current,
                prices: {
                    ...current.prices,
                    pluginBillingExpr: { [`${plugin}::${sku}`]: 'tier("base", u("calls") * 7)' },
                },
            },
        ]) {
            readSource.mockResolvedValueOnce(changed);
            await expect(save(version!)).rejects.toThrow();
        }
        configs[0].plugin_variants![0].stale = true;
        await expect(save(version!)).rejects.toThrow();
        expect(patch).not.toHaveBeenCalled();
    });

    it('initializes only an empty draft with a declared call schema, not an inherited tariff', async () => {
        configs[0].pricing = {};
        const variant = configs[0].plugin_variants![0];
        variant.compatible = false;
        variant.effective = 'inherited';
        expect((await read())[0].ready).toBe(false);
        variant.effective = '';
        const [draft] = await read();
        expect(draft).toMatchObject({ ready: true, price: null });
        patch.mockImplementationOnce(async ([change]) => {
            expect(intent).toHaveBeenCalledOnce();
            configs[0].pricing = change.pricing;
            variant.effective = change.pricing[option][plugin];
            variant.compatible = true;
        });
        expect((await save(draft.version!)).row.price).toBe(2.4);
    });

    it('does not retry or infer success after losing the PATCH acknowledgement', async () => {
        const [row] = await read();
        patch.mockImplementationOnce(async ([change]) => {
            configs[0].pricing = change.pricing;
            configs[0].plugin_variants![0].effective = change.pricing[option][plugin];
            throw new Error('timeout');
        });
        await expect(save(row.version!)).rejects.toMatchObject({ code: 'seedance_call_price_unconfirmed' });
        expect(readSource).toHaveBeenCalledTimes(2);
        expect(patch).toHaveBeenCalledOnce();
    });

    it('rejects unsupported formulas, stale writes, and prices that cannot settle exactly', async () => {
        const [{ version }] = await read();
        await expect(save(version!, 0.00000001)).rejects.toMatchObject({ code: 'seedance_call_price_precision' });
        configs[0].pricing[option] = { [plugin]: 'tier("base", u("seconds") * 2)' };
        await expect(read()).resolves.toMatchObject([{ ready: false }]);
        configs[0] = configFor(sku);
        patch.mockRejectedValueOnce(new NewApiError(409, 'PATCH', null, 'stale'));
        await expect(save(version!)).rejects.toMatchObject({ code: 'seedance_call_price_stale' });
        await expect(save(version!)).rejects.toMatchObject({ code: 'seedance_call_price_unconfirmed' });
        expect(patch).toHaveBeenCalledTimes(2);
    });
});
