import type { BrowserCatalog } from '@/lib/models/catalog-browser-types';
import { categorizeByType, categorizeByVendor } from '@/lib/models/categorize';
import type { Candidate, Content, Edition, ReviewRow } from './schema';
import { saleCells, type Rates, type Source } from './specs';

export function origin(key: string, amount: number, currency: Content['currency'], c: Candidate): Source {
    if (currency === 'CNY') return 'manual';
    if (c.dev[key] === amount) return c.base[key] === amount ? 'both' : 'dev';
    if (c.base[key] !== amount) return 'manual';
    return /:cache_write_(1h|12h)$/.test(key) ? 'estimate' : 'base';
}
export function suggested(row: ReviewRow): Rates {
    const rates: Rates = {};
    for (const { key } of row.specs) {
        const a = row.candidate.base[key],
            b = row.candidate.dev[key];
        if (a != null && b != null && a !== b) continue;
        const v = b ?? a;
        if (v != null && origin(key, v, 'USD', row.candidate) !== 'estimate') rates[key] = v;
    }
    return rates;
}
export function reviewRows(
    catalog: BrowserCatalog,
    snapshot: Candidate[],
    latest: Map<string, Edition>,
    fresh: boolean,
): ReviewRow[] {
    const candidates = new Map(snapshot.map((c) => [c.slug, c]));
    return catalog.models.flatMap((model) => {
        const { slug } = model;
        const image = categorizeByType(slug) === 'image-gen';
        const groups = catalog.tiers
            .flatMap((t) => {
                const p = model.pricesByTier[t.key];
                if (!p) return [];
                const { base, dynamic } = model.breakdownByTier?.[t.key] ?? {};
                const local = base ? Object.fromEntries(saleCells(base, image).map((c) => [c.key, c.sale])) : undefined;
                return [{ label: t.label, multiplier: t.multiplier, cells: saleCells(p, image, dynamic), local }];
            })
            .filter((g) => g.cells.length);
        if (!groups.length) return [];
        const specs = [...new Map(groups.flatMap((g) => g.cells).map((c) => [c.key, c])).values()];
        const existing = !!model.hasLocalReference || Object.values(model.breakdownByTier ?? {}).some((b) => !!b.base);
        const current = latest.get(slug) ?? null;
        const content = current?.active ? current.content : null;
        const candidate = candidates.get(slug) ?? { slug, base: {}, dev: {}, unsupported: false, metadata: {} };
        const { base, dev } = candidate;
        const matched = specs.some(({ key }) => base[key] != null || dev[key] != null);
        // A disagreement anywhere in the model blocks automatic publication, even on a non-sale item.
        const conflict = Object.keys(base).some((key) => dev[key] != null && base[key] !== dev[key]);
        // A fixed context tier also uses tiered_expr. Only saleCells knows about actual request/time overrides.
        const first =
            fresh &&
            !existing &&
            !current &&
            !candidate.unsupported &&
            !conflict &&
            !groups.some((g) => g.cells.some((c) => c.dynamic));
        // Never reuse the manual draft here: it also contains single-source prices.
        const autoRates: Rates = {};
        if (first) {
            for (const { key } of specs) {
                if (base[key] != null && base[key] === dev[key]) autoRates[key] = base[key];
            }
        }
        const same =
            matched &&
            !candidate.unsupported &&
            specs.every(({ key }) => base[key] != null && dev[key] === base[key]) &&
            [base, dev].every((r) => Object.keys(r).length === specs.length);
        const changed =
            !!content &&
            content.currency === 'USD' &&
            specs.some(({ key }) => {
                const old = content.rates[key];
                if (old == null && current?.action === 'auto-partial')
                    return base[key] != null && base[key] === dev[key];
                return (
                    old != null && ((base[key] != null && base[key] !== old) || (dev[key] != null && dev[key] !== old))
                );
            });
        const status: ReviewRow['status'] = existing
            ? 'local'
            : conflict
              ? 'conflict'
              : content && !changed
                ? 'published'
                : !matched
                  ? 'missing'
                  : same
                    ? 'full'
                    : 'partial';
        return [
            {
                slug,
                vendor: categorizeByVendor(slug),
                groups,
                specs,
                existing,
                current,
                candidate,
                status,
                changed,
                batch: first && same,
                autoRates,
            },
        ];
    });
}
