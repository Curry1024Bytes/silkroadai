export type PartnerWholesaleAmountUnit = 'million_tokens' | 'second' | 'call' | 'image';

export interface PartnerPriceCell {
    condition: string;
    label: string;
    base_cny: number | null;
    wholesale_ratio: number | null;
    wholesale_fixed_cny?: number;
    wholesale_fixed_unit?: PartnerWholesaleAmountUnit;
    retail_ratio: number | null;
    retail_fixed_cny?: number;
    retail_fixed_unit?: PartnerWholesaleAmountUnit;
    owner_ratio: number | null;
    effective_wholesale_ratio: number | null;
    wholesale_source?: 'purchase_markup';
    purchase_markup_ratio?: number;
    effective_retail_ratio: number | null;
    retail_markup_ratio?: number;
    effective_owner_ratio: number | null;
    route_ready?: boolean;
}

export interface PartnerModelPricingRow {
    group_key: string;
    group_name: string;
    billing_group: string;
    model: string;
    display_name: string;
    basis: 'native' | 'official_video_token' | 'fixed_video_second' | 'image_resolution';
    reference_source: string | null;
    supports_group_default?: boolean;
    wholesale_amount_unit?: PartnerWholesaleAmountUnit;
    fixed_second_platform_base_cny?: number;
    sd_special_spec?: { resolution: '480p' | '720p' | '1080p' | '4k'; reference: 'any' | 'with' | 'without' };
    base_prices: Array<{
        key: string;
        label: string;
        amount: number;
        unit: 'million_tokens' | 'call' | 'second' | 'image';
    }>;
    cells: PartnerPriceCell[];
}

export interface PartnerModelGroupDefault {
    group_key: string;
    group_name: string;
    billing_group: string;
    wholesale_ratio: number | null;
    retail_ratio: number | null;
    owner_ratio: number | null;
}

export interface PartnerGroupPricingMarkup {
    group_key: string;
    group_name: string;
    billing_group: string;
    markup_percent: number | null;
}
