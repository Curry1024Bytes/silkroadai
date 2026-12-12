import type { PricingCategory } from '@/lib/pricing-categories';

export type ClassifiedUnit = 'million_tokens' | 'second' | 'image' | 'call';

export interface ClassifiedPriceRow {
    id: string;
    model: string;
    display_name: string;
    unit: ClassifiedUnit;
    condition: string;
    label: string;
    purchase: number | null;
    recorded_purchase: number | null;
    retail: number | null;
    purchase_source: 'manual' | 'recorded' | null;
    retail_source: 'manual' | 'model' | 'markup' | 'live';
    is_whole_model?: boolean;
    pending_image_conversion?: boolean;
    intended_retail?: number;
    retail_drift?: boolean;
    expected_state: string;
    can_edit_purchase: boolean;
    can_edit_retail: boolean;
    reason?: string;
}

export interface ClassifiedGroup {
    id: string;
    key: string;
    display_name: string;
    category: PricingCategory;
    purchase_rate: number | null;
    retail_rate: number | null;
    sale_rules_managed: boolean;
    markup_percent: number | null;
    expected_state: string;
    can_edit_markup: boolean;
    can_edit_purchase_rate?: boolean;
    rows: ClassifiedPriceRow[];
    models?: Array<{ model: string; display_name: string; can_convert_image?: boolean }>;
}

export interface ClassifiedView {
    groups: ClassifiedGroup[];
    errors?: Array<{ id: string; message: string }>;
}

export interface ClassifiedRowEdit {
    id: string;
    expected_state: string;
    purchase?: number | null;
    retail?: number | null;
    convert_to_image?: true;
}

export interface ClassifiedGroupEdit {
    id: string;
    expected_state: string;
    expected_purchase_rate?: number | null;
    expected_retail_rate?: number | null;
    purchase_rate?: number | null;
    retail_rate?: number;
    markup_percent?: number | null;
}

export interface ClassifiedEdits {
    groups?: ClassifiedGroupEdit[];
    edits?: ClassifiedRowEdit[];
}
