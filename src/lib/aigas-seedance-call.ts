/** Dedicated AIGAS Seedance task plugin and billing group for fixed per-request models. */
export const AIGAS_SEEDANCE_CALL_PLUGIN_KEY = 'aigas-seedance-per-call';
export const AIGAS_SEEDANCE_CALL_GROUP = 'SD特惠-按次';

export const AIGAS_SEEDANCE_CALL_MODELS = [
    'sd-2.0-720-900',
    'sd-2.0-720P-官转版',
    'sd-2.5-480-fixed',
    'sd-2.5-720-301010vip',
    'sd-2.5-flash-720anci',
    'sd-2.6-flash-720-fixed',
] as const;

const modelSet: ReadonlySet<string> = new Set(AIGAS_SEEDANCE_CALL_MODELS);

export function isAigasSeedanceCallModel(model: string): model is (typeof AIGAS_SEEDANCE_CALL_MODELS)[number] {
    return modelSet.has(model);
}

type CallChannel = {
    id: number;
    status: number;
    groups: string[];
    models: string[];
    taskPluginKey?: string;
    conflictsWithSeedanceCall?: boolean;
};

/** No fallback route, foreign SKU or cross-group use of the dedicated plugin. */
export function isolatedSeedanceCallChannel(channels: readonly CallChannel[]) {
    const routes = channels.filter(
        (channel) =>
            channel.status === 1 &&
            (channel.taskPluginKey === AIGAS_SEEDANCE_CALL_PLUGIN_KEY ||
                channel.groups.includes(AIGAS_SEEDANCE_CALL_GROUP) ||
                channel.models.some(isAigasSeedanceCallModel) ||
                channel.conflictsWithSeedanceCall),
    );
    const [route] = routes;
    return routes.length === 1 &&
        !route.conflictsWithSeedanceCall &&
        route.taskPluginKey === AIGAS_SEEDANCE_CALL_PLUGIN_KEY &&
        route.groups.length === 1 &&
        route.groups[0] === AIGAS_SEEDANCE_CALL_GROUP &&
        route.models.length === AIGAS_SEEDANCE_CALL_MODELS.length &&
        AIGAS_SEEDANCE_CALL_MODELS.every((sku) => route.models.includes(sku))
        ? route
        : null;
}

/** Read the supported fixed per-request form used by task plugins. */
export function pluginCallPrice(expression: unknown): number {
    const match =
        typeof expression === 'string' &&
        /^tier\(\s*"base"\s*,\s*u\(\s*"calls"\s*\)\s*\*\s*((?:0|[1-9]\d*)(?:\.\d+)?)\s*\)$/.exec(expression.trim());
    const price = match ? Number(match[1]) : NaN;
    if (!Number.isFinite(price) || price <= 0) throw new Error('渠道专属表达式不符合固定按次价格式');
    return price;
}
