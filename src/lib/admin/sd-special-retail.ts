import 'server-only';
import { fingerprint } from '@/lib/customer-pricing/math';
import {
    AIGAS_TASK_PLUGIN_KEY,
    aigasSecondPrice,
    catalogScheduledDiscount,
    syncDictionary,
} from '@/lib/newapi/catalog-sync-advanced';
import {
    getModelPricingConfigs,
    NewApiError,
    patchModelPricingConfigs,
    type NewApiModelPricingConfig,
} from '@/lib/newapi/client';
import { USD_TO_CNY_RATE } from '@/lib/newapi/quota-units';
import { plainNumber } from '@/lib/pricing-rules/decimal';
import { isActiveSdSpecialSku, SD_SPECIAL_GROUP, sdSpecialPublicModelForSku } from '@/lib/sd-special-video';
import { readNewApiSyncSource } from './newapi-sync-source';

const WAN_SKU = /^wan3\.0-(?:480p|720p|1080p)(?:-prime)?-官方版$/;
const PLUGIN_PRICE_OPTION = 'billing_setting.plugin_billing_expr';
const PRICE_DECIMALS = 8;
const COEFFICIENT_DECIMALS = 12;
const SD_SKUS_AVAILABLE_FOR_PREPRICING = new Set(['sd-2-vip-1080', 'sd-2-vip-4k', 'sd-2.5-1080P-novideo', 'sd-2.5-4k']);

export class SdSpecialRetailError extends Error {
    constructor(
        public code: string,
        message: string,
        public status = 409,
    ) {
        super(message);
        this.name = 'SdSpecialRetailError';
    }
}

export interface SdSpecialRetailRow {
    sku: string;
    ready: boolean;
    version: string | null;
    price_cny_per_second: number | null;
    coefficient: number | null;
    group_ratio: number | null;
    channel_id: number | null;
    reason: string | null;
}

export interface SdSpecialRetailChange {
    sku: string;
    expected_version: string;
    price_cny_per_second: number;
}

interface RetailState {
    row: SdSpecialRetailRow;
    config: NewApiModelPricingConfig;
}

function checkSelection(group: string, skus: readonly string[], plugin: string) {
    if (
        (plugin === AIGAS_TASK_PLUGIN_KEY ? group !== SD_SPECIAL_GROUP : plugin !== 'aigas-wan') ||
        new Set(skus).size !== skus.length ||
        skus.some((sku) => (plugin === AIGAS_TASK_PLUGIN_KEY ? !sdSpecialPublicModelForSku(sku) : !WAN_SKU.test(sku)))
    )
        throw new SdSpecialRetailError('sd_retail_invalid_selection', '请选择有效的 SD 特惠型号。', 400);
}

function priceFor(coefficient: number, ratio: number): number {
    return Number((coefficient * ratio * USD_TO_CNY_RATE).toFixed(PRICE_DECIMALS));
}

function coefficientFor(price: number, ratio: number): number {
    const coefficient = Number((price / ratio / USD_TO_CNY_RATE).toFixed(COEFFICIENT_DECIMALS));
    if (
        !Number.isFinite(price) ||
        price <= 0 ||
        !Number.isFinite(coefficient) ||
        coefficient <= 0 ||
        priceFor(coefficient, ratio) !== price
    )
        throw new SdSpecialRetailError(
            'sd_retail_invalid_price',
            '售价必须大于零，并能按当前分组倍率保留至每秒八位小数。',
            400,
        );
    return coefficient;
}

function verifiedSecondsVariant(config: NewApiModelPricingConfig, plugin: string) {
    const variants = config.plugin_variants?.filter(({ plugin_key }) => plugin_key === plugin);
    if (variants?.length !== 1) return null;
    const variant = variants[0];
    const seconds = variant.usage_schema.seconds;
    if (!seconds || typeof seconds !== 'object' || !('type' in seconds) || !('unit' in seconds)) return null;
    return !variant.stale && seconds.type === 'number' && seconds.unit === 'second' ? variant : null;
}

async function readState(
    group: string,
    skus: readonly string[],
    plugin = AIGAS_TASK_PLUGIN_KEY,
): Promise<RetailState[]> {
    checkSelection(group, skus, plugin);
    if (!skus.length) return [];
    const [source, configs] = await Promise.all([readNewApiSyncSource(), getModelPricingConfigs(skus)]);
    const ratio = syncDictionary(source.prices.groupRatio, 'GroupRatio')[group];
    const groupRatio = typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0 ? ratio : null;
    const canConvert = Number.isFinite(USD_TO_CNY_RATE) && USD_TO_CNY_RATE > 0;
    const configBySku = new Map(configs.map((config) => [config.model_name, config]));
    const stagingSources = source.channels.filter(
        ({ status, groups, taskPluginKey, models }) =>
            status === 1 &&
            groups.length === 1 &&
            groups[0] === group &&
            taskPluginKey === plugin &&
            models.some(isActiveSdSpecialSku),
    );
    return skus.map((sku) => {
        const config = configBySku.get(sku);
        if (!config) throw new SdSpecialRetailError('sd_retail_snapshot_missing', '无法完整核对 SD 秒价。', 502);
        const row: SdSpecialRetailRow = {
            sku,
            ready: false,
            version: null,
            price_cny_per_second: null,
            coefficient: null,
            group_ratio: groupRatio,
            channel_id: null,
            reason: null,
        };
        const unready = (reason: string): RetailState => ({ row: { ...row, reason }, config });
        const enabledRoutes = source.channels.filter(({ status, models }) => status === 1 && models.includes(sku));
        const groupRoutes = enabledRoutes.filter(({ groups }) => groups.includes(group));
        if (groupRoutes.length > 1) return unready('此规格在 SD 特惠存在多个启用渠道。');
        const staged =
            plugin === AIGAS_TASK_PLUGIN_KEY &&
            enabledRoutes.length === 0 &&
            SD_SKUS_AVAILABLE_FOR_PREPRICING.has(sku) &&
            !isActiveSdSpecialSku(sku) &&
            stagingSources.length === 1;
        const channel = groupRoutes[0] ?? (staged ? stagingSources[0] : undefined);
        if (!channel) return unready('此规格尚未接入 SD 特惠启用渠道。');
        if (!staged) row.channel_id = channel.id;
        if (channel.taskPluginKey !== plugin) return unready('无法确认此规格由 AIGAS 任务插件计费。');
        if (
            channel.groups.some((name) => name !== group) ||
            enabledRoutes.some(({ id, taskPluginKey }) => id !== channel.id && taskPluginKey === plugin)
        )
            return unready('此规格与其他计费渠道或分组共用基础秒价。');
        if (groupRatio === null || !canConvert) return unready('无法确认 SD 特惠分组倍率或人民币换算。');
        const variant = verifiedSecondsVariant(config, plugin);
        if (!variant) return unready('运行中的 AIGAS 任务插件尚未声明此规格的秒数计费。');
        try {
            if (catalogScheduledDiscount(source.prices.scheduledDiscount, sku))
                return unready('此规格已启用 new-api 计时折扣。');
            const expressions = syncDictionary(config.pricing[PLUGIN_PRICE_OPTION], PLUGIN_PRICE_OPTION);
            if (Object.hasOwn(expressions, plugin)) {
                if (!variant.compatible) return unready('new-api 无法按已保存的公式对该规格计费。');
                row.coefficient = aigasSecondPrice(expressions[plugin]);
                row.price_cny_per_second = priceFor(row.coefficient, groupRatio);
                if (!Number.isFinite(row.price_cny_per_second) || row.price_cny_per_second <= 0)
                    return unready('此规格的秒价超出人民币换算范围。');
            }
        } catch {
            return unready('此规格的计费规则无法识别为固定秒价。');
        }
        row.ready = true;
        row.channel_id = channel.id;
        row.version = fingerprint([
            sku,
            group,
            channel.id,
            channel.groups,
            groupRatio,
            USD_TO_CNY_RATE,
            config.version,
            staged,
        ]);
        return { row, config };
    });
}

export async function loadSdSpecialRetail(group: string, skus: readonly string[]): Promise<SdSpecialRetailRow[]> {
    return (await readState(group, skus)).map(({ row }) => row);
}

export async function loadWanRetail(group: string, skus: readonly string[]): Promise<SdSpecialRetailRow[]> {
    return (await readState(group, skus, 'aigas-wan')).map(({ row }) => row);
}

export function saveWanRetail(group: string, changes: readonly SdSpecialRetailChange[]) {
    return saveSecondRetail(group, changes, 'aigas-wan');
}

export function saveSdSpecialRetail(group: string, changes: readonly SdSpecialRetailChange[]) {
    return saveSecondRetail(group, changes, AIGAS_TASK_PLUGIN_KEY);
}

async function saveSecondRetail(
    group: string,
    changes: readonly SdSpecialRetailChange[],
    plugin: string,
): Promise<SdSpecialRetailRow[]> {
    const skus = changes.map(({ sku }) => sku);
    const before = await readState(group, skus, plugin);
    const updates = before.flatMap(({ row, config }, index) => {
        const change = changes[index];
        if (!row.ready || row.group_ratio === null)
            throw new SdSpecialRetailError('sd_retail_not_ready', row.reason ?? '此规格暂不能编辑售价。');
        if (change.expected_version !== row.version)
            throw new SdSpecialRetailError('sd_retail_stale', '型号计费或路由已变化，请刷新后重试。');
        if (change.price_cny_per_second === row.price_cny_per_second) return [];
        const coefficient = coefficientFor(change.price_cny_per_second, row.group_ratio);
        const expressions = syncDictionary(config.pricing[PLUGIN_PRICE_OPTION], PLUGIN_PRICE_OPTION);
        return [
            {
                model_name: row.sku,
                expected_version: config.version,
                pricing: {
                    ...config.pricing,
                    [PLUGIN_PRICE_OPTION]: {
                        ...expressions,
                        [plugin]: `tier("base", u("seconds") * ${plainNumber(coefficient)})`,
                    },
                },
            },
        ];
    });
    if (!updates.length) return before.map(({ row }) => row);
    try {
        await patchModelPricingConfigs(updates);
    } catch (error) {
        if (error instanceof NewApiError && error.status === 409)
            throw new SdSpecialRetailError('sd_retail_stale', 'new-api 价格已变化，请刷新后重试。');
        if (error instanceof NewApiError && error.status >= 400 && error.status < 500 && error.status !== 408)
            throw new SdSpecialRetailError('sd_retail_rejected', 'new-api 拒绝保存秒价，请刷新后重试。', 502);
        // A lost acknowledgement can occur after the new-api transaction commits.
    }

    const unconfirmed = () =>
        new SdSpecialRetailError('sd_retail_unconfirmed', '无法确认 new-api 的售价写入结果。请刷新核对。', 502);
    const after = await readState(group, skus, plugin).catch(() => {
        throw unconfirmed();
    });
    const draftBySku = new Map(updates.map((update) => [update.model_name, fingerprint(update.pricing)]));
    if (
        after.some(({ row, config }, index) => {
            const savedDraft = draftBySku.get(row.sku);
            return (
                !row.ready ||
                row.price_cny_per_second !== changes[index].price_cny_per_second ||
                (savedDraft !== undefined && fingerprint(config.pricing) !== savedDraft)
            );
        })
    )
        throw unconfirmed();
    return after.map(({ row }) => row);
}
