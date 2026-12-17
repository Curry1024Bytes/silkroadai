import type { ChannelGroupBillingUnit } from '@/lib/channel-group-billing-unit';
import type { PlazaPriceBreakdown } from './plaza-types';
import type { TierPricing } from '@/lib/models/machine-catalog';

export interface BrowserTier {
    key: string;
    label: string;
    description?: string;
    isDefault: boolean;
    /** A uniform multiplier, or the exact values present in a mixed group (never a continuous interval). */
    multiplier?: number;
    multipliers?: number[];
    /** Actual quote units, independent of whether a displayable multiplier exists. */
    billingUnits?: ChannelGroupBillingUnit[];
}

export interface BrowserModelPricing {
    slug: string;
    upstreamDescription?: string;
    descriptionOverride?: string;
    /** Pre-composed description for SD public models that aggregate many SKU rows. */
    description?: string;
    /** Keys are current, validated memberships. A null value means that tier has no published price. */
    pricesByTier: Record<string, TierPricing | null>;
    /** Present even when empty for partner quotes: never fall back to the platform tariff. */
    multipliersByTier?: Record<string, number>;
    breakdownByTier?: Record<string, PlazaPriceBreakdown>;
    /** Review-only guard, including local references whose shape cannot currently be verified. */
    hasLocalReference?: boolean;
}

export interface BrowserCatalog {
    tiers: BrowserTier[];
    models: BrowserModelPricing[];
}
