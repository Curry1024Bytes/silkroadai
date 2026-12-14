import { parseCatalogTieredPricingExpression } from '@/lib/admin/pricing-tiered-expression';
import { categorizeByVendor, type VendorName } from '@/lib/models/categorize';
import { candidate, type Candidate } from './schema';
import { interval, tokenFields, tokenKey, type Rates } from './specs';

const providers: Partial<Record<VendorName, string>> = {
    OpenAI: 'openai',
    Anthropic: 'anthropic',
    Google: 'google',
    DeepSeek: 'deepseek',
    ByteDance: 'volcengine',
    Moonshot: 'moonshotai',
    MiniMax: 'minimax',
    Zhipu: 'zhipuai',
    Qwen: 'alibaba',
};
function record(v: unknown): Record<string, unknown> {
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function field(v: unknown, k: string) {
    const obj = record(v);
    return Object.hasOwn(obj, k) ? obj[k] : undefined;
}
function info(m: Record<string, unknown>): Candidate['metadata'] {
    const limit = record(m.limit),
        modalities = record(m.modalities);
    const result: Candidate['metadata'] = {};
    if (typeof limit.context === 'number' && Number.isSafeInteger(limit.context) && limit.context > 0)
        result.context_length = limit.context;
    if (typeof limit.output === 'number' && Number.isSafeInteger(limit.output) && limit.output > 0)
        result.max_output_tokens = limit.output;
    if (typeof m.release_date === 'string' && /^\d{4}-\d\d-\d\d$/.test(m.release_date))
        result.release_date = m.release_date;
    const caps: NonNullable<Candidate['metadata']['capabilities']> = [];
    if (m.tool_call === true) caps.push('tools');
    if (m.reasoning === true) caps.push('reasoning');
    if (m.structured_output === true) caps.push('structured_output');
    if (caps.length) result.capabilities = caps;
    for (const type of ['input', 'output'] as const) {
        const values = modalities[type];
        if (!Array.isArray(values)) continue;
        const known = (['text', 'image', 'audio', 'video', 'file'] as const).filter(
            (v) => values.includes(v) || (v === 'file' && values.includes('pdf')),
        );
        if (known.length) result[`${type}_modalities`] = known;
    }
    return result;
}
function baseRates(raw: unknown): Rates {
    if (typeof raw !== 'string' || !raw || raw.length > 16000) throw Error();
    const parsed = parseCatalogTieredPricingExpression(raw);
    if (parsed.request_multipliers.length) throw Error();
    const rates: Rates = {};
    for (const tier of parsed.tiers)
        for (const item of tokenFields) {
            const price = tier.rates[item];
            if (price != null) rates[tokenKey(interval(tier), item)] = price;
        }
    return rates;
}
function devRates(raw: unknown): Rates {
    const cost = record(raw);
    const extra = cost.tiers ?? [];
    // A legacy context_over_200k name is not evidence for an actual threshold.
    if (
        !Array.isArray(extra) ||
        extra.length > 31 ||
        (!extra.length && Object.keys(cost).some((k) => k.startsWith('context_over_')))
    )
        throw Error();
    const thresholds: number[] = [];
    for (const value of extra) {
        const { type, size } = record(field(value, 'tier'));
        if (
            type !== 'context' ||
            typeof size !== 'number' ||
            !Number.isSafeInteger(size) ||
            size <= (thresholds.at(-1) ?? 0)
        )
            throw Error();
        thresholds.push(size);
    }
    const rates: Rates = {};
    for (const [index, tier] of [cost, ...extra].entries()) {
        const range = interval({
            min_input_tokens: thresholds[index - 1] ?? null,
            max_input_tokens: thresholds[index] ?? null,
            min_inclusive: false,
            max_inclusive: index < thresholds.length,
        });
        for (const item of tokenFields) {
            const price = field(tier, item === 'audio_input' ? 'input_audio' : item);
            if (price == null) continue;
            if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) throw Error();
            rates[tokenKey(range, item)] = price;
        }
    }
    return rates;
}
export function readSources(slugs: string[], base: unknown, dev: unknown): Candidate[] {
    const data = record(field(base, 'data'));
    if (
        field(base, 'success') !== true ||
        !Object.keys(record(data.billing_expr)).length ||
        !Object.keys(record(data.billing_mode)).length ||
        !Object.keys(record(field(field(dev, 'openai'), 'models'))).length
    )
        throw Error('Invalid feed');
    return slugs.flatMap((slug) => {
        const provider = providers[categorizeByVendor(slug)];
        if (!provider) return [];
        const row = record(field(field(field(dev, provider), 'models'), slug));
        const model = row.id === slug ? row : {};
        const expr = field(data.billing_expr, slug);
        if (expr == null && !model.id) return [];
        const value: Candidate = { slug, base: {}, dev: {}, unsupported: false, metadata: info(model) };
        if (expr != null)
            try {
                if (field(data.billing_mode, slug) !== 'tiered_expr') throw Error();
                value.base = baseRates(expr);
            } catch {
                value.unsupported = true;
            }
        if (model.cost != null)
            try {
                value.dev = devRates(model.cost);
            } catch {
                value.unsupported = true;
            }
        return [candidate.parse(value)];
    });
}
async function getJson(url: string, limit: number) {
    const res = await fetch(url, {
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
        headers: { Accept: 'application/json' },
    });
    if (!res.ok || !res.body || Number(res.headers.get('content-length')) > limit) {
        await res.body?.cancel();
        throw Error();
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
            await reader.cancel();
            throw Error();
        }
        chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}
export async function fetchCandidates(slugs: string[]) {
    const [base, dev] = await Promise.all([
        getJson('https://basellm.github.io/llm-metadata/api/newapi/ratio_config-v1-base.json', 2 * 1024 * 1024),
        getJson('https://models.dev/api.json', 24 * 1024 * 1024),
    ]);
    return readSources(slugs, base, dev);
}
