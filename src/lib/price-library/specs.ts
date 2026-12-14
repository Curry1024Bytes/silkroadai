import type { TierPricing } from '@/lib/models/machine-catalog';
import type { TieredPricingTier } from '@/lib/admin/pricing-tiered-expression';

export const tokenFields = [
    'input',
    'output',
    'cache_read',
    'cache_write',
    'cache_write_1h',
    'cache_write_12h',
    'audio_input',
] as const;
const labels: Record<string, [string, string]> = {
    input: ['输入', 'Input'],
    output: ['输出', 'Output'],
    cache_read: ['缓存读取', 'Cache read'],
    cache_write: ['缓存写入', 'Cache write'],
    cache_write_1h: ['缓存写入 1h', '1h cache write'],
    cache_write_12h: ['缓存写入 12h', '12h cache write'],
    audio_input: ['音频输入', 'Audio input'],
    image_input: ['图片输入', 'Image input'],
    image_cache_read: ['图片缓存读取', 'Image cache read'],
    text_input: ['文本输入', 'Text input'],
    text_cache_read: ['文本缓存读取', 'Text cache read'],
    image_output: ['图片输出', 'Image output'],
};
const units = {
    token: ['百万 Token', '1M tokens'],
    component: ['百万 Token · 图文', '1M multimodal tokens'],
    video: ['百万视频 Token', '1M video tokens'],
    cny_per_image: ['张', 'image'],
    cny_per_request: ['次', 'request'],
    cny_per_second: ['秒', 'second'],
};
export type Unit = keyof typeof units;
export type Cell = {
    key: string;
    unit: Unit;
    item: string;
    range?: string;
    video?: 'with' | 'without';
    sale: number;
    dynamic: boolean;
};
export type Rates = Record<string, number>;
export type Source = 'both' | 'base' | 'dev' | 'manual' | 'estimate';
export type Reference = {
    currency: 'USD' | 'CNY';
    rates: Rates;
    sources: Record<string, Source>;
    reviewedAt: string;
    usdCny: number | null;
};
export function unitName(unit: Unit, en = false) {
    return units[unit][Number(en)];
}
export function cellName(cell: Cell, en = false) {
    const name =
        (cell.unit === 'token' || cell.unit === 'component' ? labels[cell.item]?.[Number(en)] : undefined) ??
        (cell.item === '' ? (en ? 'Default' : '默认规格') : cell.item);
    const video =
        cell.video === 'with'
            ? en
                ? 'With video'
                : '有参考视频'
            : cell.video === 'without'
              ? en
                  ? 'No video'
                  : '无参考视频'
              : '';
    return [cell.range, name, video].filter(Boolean).join(' · ');
}
export function sourceName(source: Source, en = false) {
    return {
        both: 'BaseLLM + models.dev',
        base: 'BaseLLM',
        dev: 'models.dev',
        manual: en ? 'Manual review' : '人工核对',
        estimate: en ? 'BaseLLM (estimated, reviewed)' : 'BaseLLM（推算后人工核对）',
    }[source];
}
export function interval(t: Omit<TieredPricingTier, 'rates' | 'name'>) {
    const lo = t.min_input_tokens,
        hi = t.max_input_tokens;
    return [
        lo === null ? '' : `${t.min_inclusive ? '≥' : '>'} ${lo.toLocaleString('en-US')}`,
        hi === null ? '' : `${t.max_inclusive ? '≤' : '<'} ${hi.toLocaleString('en-US')}`,
    ]
        .filter(Boolean)
        .join(' & ');
}
export function tokenKey(range: string, item: string) {
    return `token:${range}:${item}`;
}
/** Sale cells are the allowlist. No inheritance across units, time windows or context boundaries. */
export function saleCells(p: TierPricing, image: boolean, dynamicExpression = false): Cell[] {
    const d = p.billing_details;
    const cells: Cell[] = [];
    // A fixed context tier is also a tiered expression. Only suppress it if the actual rules are conditional.
    const dynamic = !!(
        (dynamicExpression && d?.mode !== 'tiered_token') ||
        p.customer_pricing?.condition_overrides ||
        d?.scheduled_discount ||
        (d?.mode === 'tiered_token' && d.request_multipliers?.length)
    );
    function add(unit: Unit, item: string, sale: number | null | undefined, range = '', video?: Cell['video']) {
        if (sale == null || !Number.isFinite(sale) || sale < 0) return;
        const key = unit === 'token' ? tokenKey(range, item) : `${unit}:${video ?? ''}:${item}`;
        cells.push({ unit, item, sale, dynamic, key, range, video });
    }
    if (d?.mode === 'media') {
        add(d.unit, '', d.default_price);
        for (const [res, v] of Object.entries(d.resolution_prices))
            add(d.unit, res, v, '', d.reference_video_prices ? 'without' : undefined);
        for (const [res, v] of Object.entries(d.reference_video_prices ?? {})) add(d.unit, res, v, '', 'with');
    } else if (d?.mode === 'video_token') {
        for (const c of d.cells) add('video', c.resolution, c.price, '', c.video_input === 'none' ? 'without' : 'with');
    } else if (d?.mode === 'component_token') {
        for (const [id, v] of Object.entries(d.rates))
            add(
                'component',
                (
                    { input: 'text_input', output: 'image_output', cache_read: 'text_cache_read' } as Record<
                        string,
                        string
                    >
                )[id] ?? id,
                v,
            );
    } else if (p.per_image_cny != null) {
        add(image ? 'cny_per_image' : 'cny_per_request', '', p.per_image_cny);
    } else if (d?.mode === 'tiered_token') {
        for (const t of d.tiers) for (const item of tokenFields) add('token', item, t.rates[item], interval(t));
    } else if (!d) {
        add('token', 'input', p.input_cny_per_1m);
        add('token', 'output', p.output_cny_per_1m);
    }
    return cells;
}
export function compareCell(cell: Cell, ref: Reference) {
    const rate = ref.rates[cell.key];
    if (rate == null) return null;
    const fx = ref.currency === 'CNY' ? 1 : ref.usdCny;
    const cny = fx == null ? null : rate * fx;
    const saving = cell.dynamic || !cny ? null : (1 - cell.sale / cny) * 100;
    return { rate, cny, saving, source: ref.sources[cell.key] };
}
export function savingsLabel(value: number, en = false) {
    const amount = Math.abs(value);
    if (amount < 1e-8) return en ? 'Same price' : '同价';
    const percent = amount < 0.1 ? '<0.1' : amount > 99.9 && amount < 100 ? '>99.9' : String(+amount.toFixed(1));
    return `${value > 0 ? (en ? 'Save ' : '省 ') : en ? 'Higher by ' : '高 '}${percent}%`;
}
