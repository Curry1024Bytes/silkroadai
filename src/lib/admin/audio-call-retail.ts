import 'server-only';
import { fingerprint } from '@/lib/customer-pricing/math';
import {
    AIGAS_AUDIO_MODEL as model,
    AIGAS_AUDIO_PLUGIN_KEY as plugin,
    aigasAudioCallPrice,
    catalogScheduledDiscount,
    syncDictionary,
} from '@/lib/newapi/catalog-sync-advanced';
import { getModelPricingConfigs, NewApiError, patchModelPricingConfigs } from '@/lib/newapi/client';
import { USD_TO_CNY_RATE, cnyToQuota, quotaToCny } from '@/lib/newapi/quota-units';
import { plainNumber } from '@/lib/pricing-rules/decimal';
import { readNewApiSyncSource } from './newapi-sync-source';
import { PricingPublishError } from './pricing-publish-lock';

const option = 'billing_setting.plugin_billing_expr';
const stale = () => new PricingPublishError('audio_price_stale', '按次计费公式或渠道已变化，请刷新后重试。');

/** Changing this plugin expression affects every channel that uses this plugin and model. */
async function snapshot(group: string, channelId: number) {
    const [source, [config]] = await Promise.all([readNewApiSyncSource(), getModelPricingConfigs([model])]);
    const routes = source.channels.filter((entry) => entry.status === 1 && entry.models.includes(model));
    const channel = routes[0];
    const variants = config?.plugin_variants?.filter((entry) => entry.plugin_key === plugin);
    const usage = variants?.[0]?.usage_schema.calls;
    if (
        routes.length !== 1 ||
        channel.id !== channelId ||
        channel.taskPluginKey !== plugin ||
        channel.groups.length !== 1 ||
        channel.groups[0] !== group ||
        syncDictionary(source.prices.groupRatio, 'GroupRatio')[group] !== 1 ||
        catalogScheduledDiscount(source.prices.scheduledDiscount, model) ||
        config?.model_name !== model ||
        variants?.length !== 1 ||
        !variants[0].compatible ||
        variants[0].stale ||
        !usage ||
        typeof usage !== 'object' ||
        !('type' in usage) ||
        usage.type !== 'number' ||
        !('unit' in usage) ||
        usage.unit !== 'count'
    )
        throw stale();
    const expressions = syncDictionary(config.pricing[option], option);
    if (expressions[plugin] !== syncDictionary(source.prices.pluginBillingExpr, option)[`${plugin}::${model}`])
        throw stale();
    const price = Number((aigasAudioCallPrice(expressions[plugin]) * USD_TO_CNY_RATE).toFixed(8));
    if (!Number.isFinite(price) || price <= 0) throw stale();
    const version = fingerprint([group, channelId, config.version, config.pricing, USD_TO_CNY_RATE]);
    return { config, expressions, price, version };
}

export async function loadAudioCallRetail(group: string, channelId: number) {
    const { price, version } = await snapshot(group, channelId);
    return { price, version };
}

export async function saveAudioCallRetail(group: string, channelId: number, expected: string, price: number) {
    const { config, expressions, version } = await snapshot(group, channelId);
    if (expected !== version) throw stale();
    const coefficient = Number((price / USD_TO_CNY_RATE).toFixed(12));
    if (
        !Number.isFinite(price) ||
        price <= 0 ||
        !Number.isSafeInteger(cnyToQuota(price)) ||
        Number(quotaToCny(cnyToQuota(price)).toFixed(8)) !== price ||
        Number((coefficient * USD_TO_CNY_RATE).toFixed(8)) !== price
    )
        throw new PricingPublishError('audio_price_precision', '请填写可精确结算的正数按次售价。', 400);
    const pricing = {
        ...config.pricing,
        [option]: { ...expressions, [plugin]: `tier("base", u("calls") * ${plainNumber(coefficient)})` },
    };
    try {
        await patchModelPricingConfigs([{ model_name: model, expected_version: config.version, pricing }]);
    } catch (error) {
        if (error instanceof NewApiError && error.status === 409) throw stale();
        if (error instanceof NewApiError && error.status >= 400 && error.status < 500 && error.status !== 408)
            throw new PricingPublishError('audio_price_rejected', '计费服务拒绝保存按次售价，请刷新后重试。', 502);
        // A timeout may follow a committed PATCH. Verify the complete draft without retrying the write.
    }
    const after = await snapshot(group, channelId).catch(() => null);
    if (!after || after.price !== price || fingerprint(after.config.pricing) !== fingerprint(pricing))
        throw new PricingPublishError('audio_price_unconfirmed', '无法确认按次售价，刷新后请核对实际计费。', 502);
}
