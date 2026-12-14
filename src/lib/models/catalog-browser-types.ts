import type { PlazaPriceBreakdown } from './plaza-types';
import type { TierPricing } from '@/lib/models/machine-catalog';

export interface BrowserTier {
    key: string;
    label: string;
    description?: string;
    isDefault: boolean;
    /** Configured new-api GroupRatio for the platform's public billing group. */
    multiplier?: number;
}

export interface BrowserModelPricing {
    slug: string;
    upstreamDescription?: string;
    descriptionOverride?: string;
    /** Pre-composed description for SD public models that aggregate many SKU rows. */
    description?: string;
    /** Keys are current, validated memberships. A null value means that tier has no published price. */
    pricesByTier: Record<string, TierPricing | null>;
    breakdownByTier?: Record<string, PlazaPriceBreakdown>;
}

export interface BrowserCatalog {
    tiers: BrowserTier[];
    models: BrowserModelPricing[];
}
