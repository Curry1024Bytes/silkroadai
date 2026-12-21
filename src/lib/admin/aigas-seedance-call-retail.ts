import 'server-only';

import { groupTieredExpression } from './pricing-tiered-expression';
import { fingerprint } from '@/lib/customer-pricing/math';
import {
    AIGAS_SEEDANCE_CALL_GROUP,
    AIGAS_SEEDANCE_CALL_MODELS,
    AIGAS_SEEDANCE_CALL_PLUGIN_KEY,
    isAigasSeedanceCallModel,
    isolatedSeedanceCallChannel,
} from '@/lib/aigas-seedance-call';
import { pluginCallPrice, catalogScheduledDiscount, syncDictionary } from '@/lib/newapi/catalog-sync-advanced';
import {
    getModelPricingConfigs,
    NewApiError,
    patchModelPricingConfigs,
    type NewApiModelPricingConfig,
} from '@/lib/newapi/client';
import { USD_TO_CNY_RATE, cnyToQuota, quotaToCny } from '@/lib/newapi/quota-units';
import { plainNumber } from '@/lib/pricing-rules/decimal';
import { readNewApiSyncSource } from './newapi-sync-source';
import { PricingPublishError } from './pricing-publish-lock';

const option = 'billing_setting.plugin_billing_expr';

export interface AigasSeedanceCallRetailRow {
    sku: (typeof AIGAS_SEEDANCE_CALL_MODELS)[number];
    ready: boolean;
    version: string | null;
    price: number | null;
    channel_id: number | null;
    reason: string | null;
}

type Snapshot = {
    source: Awaited<ReturnType<typeof readNewApiSyncSource>>;
    rows: Map<string, { row: AigasSeedanceCallRetailRow; config: NewApiModelPricingConfig }>;
};

const stale = () => new PricingPublishError('seedance_call_price_stale', '按次计费公式或渠道已变化，请刷新后重试。');

function assertSelection(group: string, models: readonly string[]) {
    if (
        group !== AIGAS_SEEDANCE_CALL_GROUP ||
        new Set(models).size !== models.length ||
        models.some((model) => !isAigasSeedanceCallModel(model))
    ) {
        throw new PricingPublishError(
            'seedance_call_price_scope',
            '独立按次插件仅支持 SD特惠-按次 的六个指定型号。',
            400,
        );
    }
}

function callUsageSchema(variant: { usage_schema: Record<string, unknown>; stale?: boolean; compatible: boolean }) {
    const calls = variant.usage_schema.calls;
    if (!calls || typeof calls !== 'object' || Array.isArray(calls)) return false;
    const schema = calls as Record<string, unknown>;
    return (
        !variant.stale &&
        Object.keys(variant.usage_schema).length === 1 &&
        schema.type === 'number' &&
        schema.unit === 'count'
    );
}

async function readSnapshot(group: string, models: readonly string[]): Promise<Snapshot> {
    assertSelection(group, models);

    const [source, configs] = await Promise.all([readNewApiSyncSource(), getModelPricingConfigs(models)]);
    const ratio = syncDictionary(source.prices.groupRatio, 'GroupRatio')[group];
    const channel = isolatedSeedanceCallChannel(source.channels);
    const configByModel = new Map(configs.map((config) => [config.model_name, config]));

    const rows = new Map<string, { row: AigasSeedanceCallRetailRow; config: NewApiModelPricingConfig }>();
    for (const sku of models) {
        const config = configByModel.get(sku);
        if (!config)
            throw new PricingPublishError('seedance_call_price_snapshot', '无法完整核对六个按次型号价格配置。', 502);
        const base: AigasSeedanceCallRetailRow = {
            sku: sku as AigasSeedanceCallRetailRow['sku'],
            ready: false,
            version: null,
            price: null,
            channel_id: null,
            reason: null,
        };
        const unready = (reason: string) => ({ row: { ...base, reason }, config });

        if (!channel || !Object.hasOwn(source.groups, group)) {
            rows.set(sku, unready('需使用仅包含六个指定型号、且只加入 SD特惠-按次 的独立插件渠道。'));
            continue;
        }
        if (ratio !== 1 || !Number.isFinite(USD_TO_CNY_RATE) || USD_TO_CNY_RATE <= 0) {
            rows.set(sku, unready('必须先核实 SD特惠-按次分组倍率为 1 和人民币换算配置。'));
            continue;
        }
        const variants = config.plugin_variants?.filter(
            (variant) => variant.plugin_key === AIGAS_SEEDANCE_CALL_PLUGIN_KEY,
        );
        if (variants?.length !== 1 || !callUsageSchema(variants[0])) {
            rows.set(sku, unready('运行中的独立插件尚未为此型号声明 calls 按次用量。'));
            continue;
        }
        if (groupTieredExpression(syncDictionary(source.prices.groupBillingExpr, 'group_billing_expr'), sku, group)) {
            rows.set(sku, unready('已有分组计费公式，请先核对计费配置。'));
            continue;
        }
        if (catalogScheduledDiscount(source.prices.scheduledDiscount, sku)) {
            rows.set(sku, unready('此型号配置了限时折扣，不能使用固定按次售价。'));
            continue;
        }

        let price: number | null = null;
        let runtimeExpressions: Record<string, unknown>;
        try {
            const expressions = syncDictionary(config.pricing[option], option);
            runtimeExpressions = syncDictionary(source.prices.pluginBillingExpr, option);
            const expression = expressions[AIGAS_SEEDANCE_CALL_PLUGIN_KEY];
            if (expression !== runtimeExpressions[`${AIGAS_SEEDANCE_CALL_PLUGIN_KEY}::${sku}`]) {
                rows.set(sku, unready('new-api 定价草稿与生效中的按次公式不一致，请先同步配置。'));
                continue;
            }
            const variant = variants[0];
            if (Object.hasOwn(expressions, AIGAS_SEEDANCE_CALL_PLUGIN_KEY)) {
                if (!variant.compatible || variant.effective !== expression) {
                    rows.set(sku, unready('当前按次公式尚未生效或与用量不兼容。'));
                    continue;
                }
                price = Number(
                    (pluginCallPrice(expressions[AIGAS_SEEDANCE_CALL_PLUGIN_KEY]) * USD_TO_CNY_RATE).toFixed(8),
                );
                coefficientFor(price);
            } else if (
                variant.effective !== '' ||
                Object.keys(expressions).length ||
                [
                    'ModelPrice',
                    'ModelRatio',
                    'billing_setting.billing_expr',
                    'billing_setting.task_billing_pricing',
                ].some((key) => Object.hasOwn(config.pricing, key)) ||
                [
                    source.prices.modelPrice,
                    source.prices.modelRatio,
                    source.prices.billingExpr,
                    source.prices.taskBillingPricing,
                ].some((raw) => Object.hasOwn(syncDictionary(raw, 'pricing'), sku))
            ) {
                rows.set(sku, unready('此型号已有其他计费方式或继承公式，不能直接创建按次售价。'));
                continue;
            }
        } catch {
            rows.set(sku, unready('此型号当前公式不是受支持的固定 calls 按次公式。'));
            continue;
        }

        const version = fingerprint([
            sku,
            group,
            channel.id,
            channel.groups,
            channel.models,
            ratio,
            USD_TO_CNY_RATE,
            config.version,
            config.pricing,
            runtimeExpressions[`${AIGAS_SEEDANCE_CALL_PLUGIN_KEY}::${sku}`],
            variants[0].usage_schema,
            variants[0].compatible,
            variants[0].stale,
        ]);
        rows.set(sku, {
            row: { ...base, ready: true, version, price, channel_id: channel.id },
            config,
        });
    }
    return { rows, source };
}

export async function loadAigasSeedanceCallRetail(group: string, models: readonly string[]) {
    if (!models.length) return [];
    const snapshot = await readSnapshot(group, models);
    return models.map((model) => snapshot.rows.get(model)!.row);
}

function coefficientFor(price: number): number {
    const coefficient = Number((price / USD_TO_CNY_RATE).toFixed(12));
    if (
        !Number.isFinite(price) ||
        price <= 0 ||
        !Number.isSafeInteger(cnyToQuota(price)) ||
        Number(quotaToCny(cnyToQuota(price)).toFixed(8)) !== price ||
        Number((coefficient * USD_TO_CNY_RATE).toFixed(8)) !== price
    ) {
        throw new PricingPublishError('seedance_call_price_precision', '请填写可精确结算的正数按次售价。', 400);
    }
    return coefficient;
}

export async function saveAigasSeedanceCallRetail(
    group: string,
    sku: string,
    expected: string,
    price: number,
    beforePatch: () => Promise<void>,
) {
    assertSelection(group, [sku]);
    const before = await readSnapshot(group, [sku]);
    const current = before.rows.get(sku)!;
    if (!current.row.ready || !current.row.version) throw stale();
    if (expected !== current.row.version) throw stale();
    const coefficient = coefficientFor(price);
    if (current.row.price === price) return { row: current.row, source: before.source };

    const expressions = syncDictionary(current.config.pricing[option], option);
    const pricing = {
        ...current.config.pricing,
        [option]: {
            ...expressions,
            [AIGAS_SEEDANCE_CALL_PLUGIN_KEY]: `tier("base", u("calls") * ${plainNumber(coefficient)})`,
        },
    };
    await beforePatch();
    try {
        await patchModelPricingConfigs([{ model_name: sku, expected_version: current.config.version, pricing }]);
    } catch (error) {
        if (error instanceof NewApiError && !error.ambiguousSideEffect && error.status === 409) throw stale();
        if (
            error instanceof NewApiError &&
            !error.ambiguousSideEffect &&
            error.status >= 400 &&
            error.status < 500 &&
            error.status !== 408
        ) {
            throw new PricingPublishError(
                'seedance_call_price_rejected',
                '计费服务拒绝保存按次售价，请刷新后重试。',
                502,
            );
        }
        throw new PricingPublishError(
            'seedance_call_price_unconfirmed',
            '按次售价提交结果未确认，请按发布记录核对原请求，勿重复提交。',
            502,
        );
    }

    const after = await readSnapshot(group, [sku]).catch(() => null);
    const saved = after?.rows.get(sku);
    if (
        !after ||
        !saved?.row.ready ||
        saved.row.channel_id !== current.row.channel_id ||
        saved.row.price !== price ||
        fingerprint(saved.config.pricing) !== fingerprint(pricing)
    ) {
        throw new PricingPublishError(
            'seedance_call_price_unconfirmed',
            '无法确认按次售价，刷新后请核对实际计费。',
            502,
        );
    }
    return { row: saved.row, source: after.source };
}
