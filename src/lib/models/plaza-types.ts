import type { BrowserTier } from './catalog-browser-types';
import type { TypeName } from './categorize';
import type { TierPricing } from './machine-catalog';

export interface PlazaPriceBreakdown {
    /** Confirmed provider list price in CNY. */
    base?: TierPricing;
    /** Public sale fraction of that official price, when verified across the rates. */
    groupMultiplier?: number;
    dynamic: boolean;
}

/** Explicit Portal tariffs; never reverse-engineered into new-api ratio fields. */
export interface PlazaTariffs {
    probes?: { asOf: number; paused: boolean; groups: Record<string, ProbeStats> };
    reference?: import('@/lib/price-library/specs').Reference;
    type: TypeName;
    tiers: BrowserTier[];
    pricesByTier: Record<string, TierPricing | null>;
    breakdownByTier?: Record<string, PlazaPriceBreakdown>;
    /** Null when no priced SD 特惠 specification can supply a request without reference video. */
    sdVideoRequest?: { resolution: string; duration: number; images?: string[] } | null;
}

export interface PlazaViewer {
    id: string;
    newapi_user_id?: number | null;
    newapi_access_token?: string | null;
}

export interface ProbeStats {
    disabled?: boolean;
    hours: string;
    passed: number;
    failed: number;
    unknown: number;
    latest: number;
    ttftMs: number | null;
    tps: number | null;
    durationMs: number | null;
}
