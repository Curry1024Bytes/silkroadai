import { channelGroupBillingUnitLabel, type ChannelGroupBillingUnit } from '@/lib/channel-group-billing-unit';
import type { BrowserTier } from './catalog-browser-types';
import type { TypeName } from './categorize';
import type { TierPricing } from './machine-catalog';
import { formatTieredPrice } from './tiered-pricing-details';

/** Older catalog rows reuse per_image_cny for fixed requests. Only an explicit fixed
 * unit can refine that amount; seconds require their own structured rate. */
export function withFixedBillingUnit(price: TierPricing, configured: unknown): TierPricing {
    if (
        price.billing_details ||
        price.per_image_cny == null ||
        price.input_cny_per_1m != null ||
        price.output_cny_per_1m != null ||
        (configured !== 'call' && configured !== 'image')
    )
        return price;
    return {
        ...price,
        billing_details: {
            version: 1,
            mode: 'media',
            unit: configured === 'image' ? 'cny_per_image' : 'cny_per_request',
            default_price: price.per_image_cny,
            resolution_prices: {},
        },
    };
}

export function tariffUnits(price: TierPricing, type: TypeName): ChannelGroupBillingUnit[] {
    const details = price.billing_details;
    if (details?.mode === 'media') {
        if (details.unit === 'cny_per_second') return ['second'];
        return [details.unit === 'cny_per_image' ? 'image' : 'call'];
    }
    // Video, time, component and tiered token matrices are still billed in tokens.
    if (details) return ['token'];
    const units: ChannelGroupBillingUnit[] = [];
    if (price.per_image_cny != null) units.push(type === 'image-gen' ? 'image' : 'call');
    if (price.input_cny_per_1m != null || price.output_cny_per_1m != null) units.push('token');
    return units;
}

/** Fixed partner amounts are converted to internal coefficients for publication, not customer discounts. */
export function partnerDisplayMultiplier(price: TierPricing, ratio?: number): number | undefined {
    // Keep an explicit neutral group rate, but never infer one from a missing quote.
    if (ratio === 1) return ratio;
    if (
        price.per_image_cny != null ||
        price.billing_details?.mode === 'media' ||
        price.billing_details?.mode === 'video_token'
    )
        return undefined;
    return displayMultiplier(ratio) ? ratio : undefined;
}

export function displayMultiplier(value?: number | null): value is number {
    return value != null && Number.isFinite(value) && value > 0;
}

function unitLabel(unit: ChannelGroupBillingUnit, en: boolean): string {
    if (unit === 'token') return en ? 'Per token' : '按 Token';
    return channelGroupBillingUnitLabel(unit, en);
}

export function billingLabel(units: ChannelGroupBillingUnit[], en: boolean): string {
    if (units.length > 1) return en ? 'Priced per model' : '按模型计费';
    return units.length ? unitLabel(units[0], en) : '';
}

export function tierMultipliers(tier: BrowserTier): number[] {
    return tier.multipliers ?? (displayMultiplier(tier.multiplier) ? [tier.multiplier] : []);
}

export function tariffLabel(tier: BrowserTier, en: boolean): string {
    const values = tierMultipliers(tier);
    const billing = billingLabel(tier.billingUnits ?? [], en);
    const ratio =
        values.length > 1
            ? `×${formatTieredPrice(values[0])}–×${formatTieredPrice(values[values.length - 1])}`
            : values.length
              ? `×${formatTieredPrice(values[0])}`
              : '';
    return [ratio, billing].filter(Boolean).join(' · ');
}

/** Aggregate exact memberships only. Reset any broader summary before narrowing to one vendor. */
export function summarizeTariffs(tiers: BrowserTier[], memberships: BrowserTier[]): BrowserTier[] {
    const byKey = new Map<string, { ratios: Set<number>; units: Set<ChannelGroupBillingUnit> }>();
    for (const tier of memberships) {
        const bucket = byKey.get(tier.key) ?? { ratios: new Set<number>(), units: new Set<ChannelGroupBillingUnit>() };
        if (displayMultiplier(tier.multiplier)) bucket.ratios.add(tier.multiplier);
        for (const unit of tier.billingUnits ?? []) bucket.units.add(unit);
        byKey.set(tier.key, bucket);
    }
    return tiers.flatMap(({ key, label, isDefault, description }) => {
        const bucket = byKey.get(key);
        if (!bucket) return [];
        const ratios = [...bucket.ratios].sort((a, b) => a - b);
        const units = [...bucket.units].sort();
        const tier: BrowserTier = { key, label, isDefault, ...(description && { description }) };
        if (ratios.length === 1 && !units.length) tier.multiplier = ratios[0];
        else if (ratios.length) tier.multipliers = ratios;
        if (units.length) tier.billingUnits = units;
        return [tier];
    });
}
