import { ceilToScale, divide, max, multiply, parseDecimal, toNumber } from '@/lib/pricing-rules/decimal';
import type { PartnerAdminModelComparison, PartnerAdminPriceAmount } from './admin-price-comparison';
import type { PartnerModelPricingRow } from './model-pricing-types';
import { ratioSchema } from './ratio';

export interface PurchaseMarkupQuote {
    group_key: string;
    model: string;
    condition: string;
    ratio: number | null;
}

type PricePair = { base: number; purchase: number };

function markupFactor(markupPercent: number) {
    const percent = parseDecimal(markupPercent);
    const hundred = BigInt(100);
    return { n: percent.n + hundred * percent.d, d: hundred * percent.d };
}

function roundMarkupRatio(required: ReturnType<typeof parseDecimal>): number | null {
    const parsed = ratioSchema.safeParse(toNumber(ceilToScale(required, 6)));
    return parsed.success ? parsed.data : null;
}

export function markupWholesaleRatio(wholesaleRatio: number | null, markupPercent: number): number | null {
    if (wholesaleRatio == null || !Number.isFinite(wholesaleRatio) || wholesaleRatio <= 0) return null;
    if (!Number.isFinite(markupPercent) || markupPercent < 0 || markupPercent > 1000) return null;
    return roundMarkupRatio(multiply(parseDecimal(wholesaleRatio), markupFactor(markupPercent)));
}

function nativePricePairs(
    bases: readonly PartnerAdminPriceAmount[],
    purchases: readonly PartnerAdminPriceAmount[],
): PricePair[] | null {
    // A fixed-price model applies one fee per call to every upstream image variant.
    if (bases.length === 1 && bases[0].unit === 'call') {
        const variants = purchases.filter((purchase) => purchase.unit === 'call');
        return variants.map((variant) => ({ base: bases[0].amount, purchase: variant.amount }));
    }

    const pairs: PricePair[] = [];
    for (const base of bases) {
        const matches = purchases.filter((purchase) => purchase.key === base.key && purchase.unit === base.unit);
        // A flat procurement rule uses names such as `input`; tiered quotes use `0:input`.
        const flatKey = base.key.replace(/^\d+:/, '');
        const candidates = matches.length
            ? matches
            : purchases.filter((purchase) => purchase.key === flatKey && purchase.unit === base.unit);
        if (candidates.length !== 1) return null;
        pairs.push({ base: base.amount, purchase: candidates[0].amount });
    }
    return pairs;
}

function pricePairs(
    row: PartnerModelPricingRow,
    condition: string,
    purchases: readonly PartnerAdminPriceAmount[],
): PricePair[] | null {
    if (row.basis === 'native') return condition === '' ? nativePricePairs(row.base_prices, purchases) : null;

    if (row.basis === 'fixed_video_second') {
        const [base] = row.base_prices;
        if (condition !== '' || row.base_prices.length !== 1 || base.key !== 'second' || base.unit !== 'second')
            return null;
        const seconds = purchases.filter((purchase) => purchase.key === 'second' && purchase.unit === 'second');
        return seconds.length === 1 ? [{ base: base.amount, purchase: seconds[0].amount }] : null;
    }

    if (!condition) return null;
    const cell = row.cells.find((cell) => cell.condition === condition);
    const matching = purchases.filter(
        (purchase) =>
            purchase.key === condition &&
            purchase.unit === (row.basis === 'image_resolution' ? 'image' : 'million_tokens'),
    );
    return cell?.base_cny != null && matching.length === 1
        ? [{ base: cell.base_cny, purchase: matching[0].amount }]
        : null;
}

/** The stored multiplier must cover the marked-up procurement cost of every billed component. */
export function purchaseMarkupRatio(
    row: PartnerModelPricingRow,
    condition: string,
    purchases: readonly PartnerAdminPriceAmount[],
    markupPercent: number,
): number | null {
    if (!Number.isFinite(markupPercent) || markupPercent < 0 || markupPercent > 1000) return null;
    const pairs = pricePairs(row, condition, purchases);
    if (!pairs?.length) return null;

    const markup = markupFactor(markupPercent);
    let required = parseDecimal(0);
    for (const { base, purchase } of pairs) {
        if (!Number.isFinite(base) || !Number.isFinite(purchase) || base < 0 || purchase < 0) return null;
        if (purchase === 0) continue;
        if (base === 0) return null;
        required = max(required, divide(multiply(parseDecimal(purchase), markup), parseDecimal(base)));
    }

    return roundMarkupRatio(required);
}

/** The lowest multiplier that still covers the upstream purchase cost of every billed component. */
export function purchaseCostFloorRatio(
    row: PartnerModelPricingRow,
    condition: string,
    purchases: readonly PartnerAdminPriceAmount[],
): number | null {
    return purchaseMarkupRatio(row, condition, purchases, 0);
}

/** True only when the upstream purchase cost is known and the multiplier does not cover it. */
export function sellsBelowPurchaseCost(
    row: PartnerModelPricingRow,
    condition: string,
    purchases: readonly PartnerAdminPriceAmount[],
    ratio: number | null,
): boolean {
    if (ratio == null || !Number.isFinite(ratio) || ratio <= 0) return false;
    const floor = purchaseCostFloorRatio(row, condition, purchases);
    return floor != null && ratio < floor - 1e-9;
}

export function quotePurchaseMarkup(
    rows: readonly PartnerModelPricingRow[],
    comparisons: readonly PartnerAdminModelComparison[],
    markupPercent: number,
): PurchaseMarkupQuote[] {
    const modelKey = (group: string, model: string) => JSON.stringify([group, model]);
    const byModel = new Map(comparisons.map((entry) => [modelKey(entry.group_key, entry.model), entry]));
    return rows.flatMap((row) => {
        const comparison = byModel.get(modelKey(row.group_key, row.model));
        const conditions =
            row.basis === 'official_video_token' || row.basis === 'image_resolution'
                ? row.cells.map((cell) => cell.condition).filter(Boolean)
                : [''];
        return conditions.map((condition) => ({
            group_key: row.group_key,
            model: row.model,
            condition,
            ratio: purchaseMarkupRatio(
                row,
                condition,
                comparison?.cells.find((cell) => cell.condition === condition)?.purchase_prices ?? [],
                markupPercent,
            ),
        }));
    });
}
