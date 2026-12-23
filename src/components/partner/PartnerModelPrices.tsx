'use client';

import { Fragment, useEffect, useId, useState } from 'react';
import { ChevronDown, RotateCcw, Save, Search } from 'lucide-react';
import {
    PRICING_CATEGORIES,
    pricingCategoryForUnit,
    pricingCategoryLabel,
    type PricingCategory,
} from '@/lib/pricing-categories';
import { BillingGroupLabel } from '@/components/admin/BillingGroupLabel';
import { BillingGroupSelect } from '@/components/admin/BillingGroupSelect';
import type {
    PartnerAdminGroupComparison,
    PartnerAdminModelComparison,
    PartnerAdminPriceAmount,
} from '@/lib/partner/admin-price-comparison';
import type {
    PartnerGroupPricingMarkup,
    PartnerModelGroupDefault,
    PartnerModelPricingRow,
    PartnerPriceCell,
} from '@/lib/partner/model-pricing-types';
import { markupWholesaleRatio, purchaseMarkupRatio, sellsBelowPurchaseCost } from '@/lib/partner/purchase-markup';

type Side = 'wholesale' | 'retail';
type EditableRatio = 'wholesale_ratio' | 'retail_ratio' | 'owner_ratio';
type PriceUnit = PartnerModelPricingRow['base_prices'][number]['unit'];
type ModelPriceChange = {
    ratio: number | null;
    validFixedAmount?: boolean;
    payload: { group_key: string; model: string; condition: string } & (
        | { ratio: number | null }
        | { price_cny_per_second: number | null }
        | { price_cny_per_image: number | null }
        | { price_cny_per_million_tokens: number }
        | { price_cny_per_call: number }
    );
};
interface PricingResponse {
    prices: PartnerModelPricingRow[];
    group_defaults?: PartnerModelGroupDefault[];
    group_purchase_markups?: PartnerGroupPricingMarkup[];
    group_retail_markups?: PartnerGroupPricingMarkup[];
    group_comparisons?: PartnerAdminGroupComparison[];
    model_comparisons?: PartnerAdminModelComparison[];
    comparison_unavailable?: boolean;
    pending_tenant_count?: number;
}

function cellId(group: string, model: string, condition: string): string {
    return JSON.stringify([group, model, condition]);
}

function draftRatio(draft: string | undefined, saved: number | null): number | null {
    if (draft === undefined) return saved;
    return draft.trim() === '' ? null : Number(draft);
}

const formatCny = new Intl.NumberFormat('en', { maximumFractionDigits: 6 });

function priceUnit(unit: PriceUnit, en: boolean): string {
    if (unit === 'call') return en ? 'request' : '次';
    if (unit === 'second') return en ? 'second' : '秒';
    if (unit === 'image') return en ? 'request' : '次';
    return en ? '1M tokens' : '百万 token';
}

function inputValue(ratio: number | null, secondBase: number | null): string {
    if (ratio === null) return '';
    return secondBase === null ? String(ratio) : String(Number((ratio * secondBase).toFixed(12)));
}

function usesConditionPrices(row: PartnerModelPricingRow) {
    return row.basis === 'official_video_token' || row.basis === 'image_resolution';
}

function fixedCellBase(row: PartnerModelPricingRow, cell: PartnerPriceCell): number | null {
    return row.basis === 'image_resolution'
        ? cell.base_cny
        : (row.base_prices.find((price) => price.unit === 'second')?.amount ?? null);
}

function priceAmountUnit(row: PartnerModelPricingRow, field: EditableRatio): PriceUnit | undefined {
    return field === 'owner_ratio' ? undefined : row.wholesale_amount_unit;
}

function priceAmountBase(row: PartnerModelPricingRow, cell: PartnerPriceCell): number | null {
    if (!row.wholesale_amount_unit) return null;
    if (cell.base_cny !== null) return cell.base_cny;
    if (usesConditionPrices(row) || row.base_prices.length !== 1) return null;
    return row.base_prices[0].amount;
}

function fixedPriceForField(cell: PartnerPriceCell, field: EditableRatio) {
    return field === 'wholesale_ratio'
        ? { amount: cell.wholesale_fixed_cny, unit: cell.wholesale_fixed_unit }
        : field === 'retail_ratio'
          ? { amount: cell.retail_fixed_cny, unit: cell.retail_fixed_unit }
          : {};
}

function priceAmountInput(row: PartnerModelPricingRow, cell: PartnerPriceCell, field: EditableRatio): string {
    const fixed = fixedPriceForField(cell, field);
    if (fixed.amount != null && fixed.unit === row.wholesale_amount_unit) return String(fixed.amount);
    const base = priceAmountBase(row, cell);
    return base === null ? '' : inputValue(cell[field], base);
}

function rowPricingCategory(row: PartnerModelPricingRow): PricingCategory {
    const component = row.base_prices.some(({ key }) => key === 'image_input' || key === 'image_cache_read');
    return pricingCategoryForUnit(row.wholesale_amount_unit, component);
}

function priceAmountBases(row: PartnerModelPricingRow, cell: PartnerPriceCell): number[] {
    const base = priceAmountBase(row, cell);
    return base === null ? row.cells.flatMap(({ base_cny }) => (base_cny == null ? [] : [base_cny])) : [base];
}

function fixedPricePayload(unit: PriceUnit, amount: number) {
    switch (unit) {
        case 'million_tokens':
            return { price_cny_per_million_tokens: amount };
        case 'second':
            return { price_cny_per_second: amount };
        case 'call':
            return { price_cny_per_call: amount };
        case 'image':
            return { price_cny_per_image: amount };
    }
}

function manualCellRatio(
    row: PartnerModelPricingRow,
    cell: PartnerPriceCell,
    draft: string | undefined,
    field: EditableRatio,
): number | null {
    if (draft === undefined) return cell[field];
    const current = draftRatio(draft, null);
    if (current === null) return null;
    if (priceAmountUnit(row, field)) {
        const base = priceAmountBase(row, cell);
        return base === null ? null : current / base;
    }
    return current / (fixedCellBase(row, cell) ?? 1);
}

function inheritedModelRatio(
    row: PartnerModelPricingRow,
    modelCell: PartnerPriceCell,
    cell: PartnerPriceCell,
    modelDraft: string | undefined,
    field: EditableRatio,
): number | null {
    const unit = priceAmountUnit(row, field);
    if (unit && cell.base_cny !== null) {
        const fixed = fixedPriceForField(modelCell, field);
        const storedAmount = fixed.unit === unit ? (fixed.amount ?? null) : null;
        const amount = draftRatio(modelDraft, storedAmount);
        return amount === null ? (modelDraft === undefined ? modelCell[field] : null) : amount / cell.base_cny;
    }
    return draftRatio(modelDraft, modelCell[field]);
}

function hasChangedUnit(
    row: PartnerModelPricingRow,
    cell: PartnerPriceCell,
    draft: string | undefined,
    field: EditableRatio,
) {
    const fixed = fixedPriceForField(cell, field);
    return draft === undefined && fixed.amount != null && fixed.unit !== row.wholesale_amount_unit;
}

function blocksPriceInheritance(
    row: PartnerModelPricingRow,
    cell: PartnerPriceCell,
    draft: string | undefined,
    modelCell: PartnerPriceCell,
    modelDraft: string | undefined,
    manualRatio: number | null,
    field: EditableRatio,
) {
    return (
        hasChangedUnit(row, cell, draft, field) ||
        (!!cell.condition && manualRatio === null && hasChangedUnit(row, modelCell, modelDraft, field))
    );
}

function GroupRatio({ value }: { value: number | null | undefined }) {
    return value == null ? '—' : <span className="font-mono">{formatCny.format(value)}×</span>;
}

function GroupSecondRange({ range: [min, max], unit }: { range: [number, number]; unit: string }) {
    return (
        <span className="whitespace-nowrap">
            ¥{formatCny.format(min)}
            {min !== max && `–${formatCny.format(max)}`} / {unit}
        </span>
    );
}

function ModelPriceSummary({
    prices,
    en,
}: {
    prices: Array<{
        ratio: number | null;
        secondBase: number | null;
        basis: PartnerModelPricingRow['basis'];
        unit?: PriceUnit;
    }>;
    en: boolean;
}) {
    const amounts = prices.flatMap(({ ratio, secondBase }) =>
        ratio != null && Number.isFinite(ratio) && ratio > 0 ? [ratio * (secondBase ?? 1)] : [],
    );
    if (!amounts.length) return '—';
    const basis = prices[0].basis;
    const unit = prices[0].unit;
    const min = Math.min(...amounts);
    const max = Math.max(...amounts);
    if (prices.length === amounts.length && unit && prices.every((price) => price.unit === unit))
        return <GroupSecondRange range={[min, max]} unit={priceUnit(unit, en)} />;
    if (
        prices.length !== amounts.length ||
        basis === 'official_video_token' ||
        prices.some((price) => price.basis !== basis || price.unit !== unit)
    )
        return en ? 'By model' : '按模型';
    if (basis === 'fixed_video_second' || basis === 'image_resolution')
        return (
            <GroupSecondRange
                range={[min, max]}
                unit={priceUnit(basis === 'image_resolution' ? 'image' : 'second', en)}
            />
        );
    if (min === max) return <GroupRatio value={min} />;
    return (
        <span className="whitespace-nowrap font-mono">
            {formatCny.format(min)}–{formatCny.format(max)}×
        </span>
    );
}

function ComparisonAmounts({ amounts = [], en }: { amounts?: PartnerAdminPriceAmount[]; en: boolean }) {
    if (!amounts.length) return '—';
    if (amounts.length === 1)
        return (
            <span className="whitespace-nowrap">
                ¥{formatCny.format(amounts[0].amount)} / {priceUnit(amounts[0].unit, en)}
            </span>
        );
    return (
        <details>
            <summary className="cursor-pointer whitespace-nowrap">{en ? 'View rates' : '查看单价'}</summary>
            {amounts.map(({ key, label, amount, unit }) => (
                <div key={key} className="mt-1 whitespace-nowrap">
                    {label} ¥{formatCny.format(amount)} / {priceUnit(unit, en)}
                </div>
            ))}
        </details>
    );
}

function PriceAmounts({
    row,
    conditionBase,
    ratio,
    en,
}: {
    row: PartnerModelPricingRow;
    conditionBase: number | null;
    ratio: number | null;
    en: boolean;
}) {
    if (ratio === null || !Number.isFinite(ratio) || ratio <= 0) return null;
    const tokenUnit = priceUnit(row.basis === 'image_resolution' ? 'image' : 'million_tokens', en);
    if (conditionBase !== null) {
        return (
            <div className="mt-1 text-xs opacity-80">
                ¥{formatCny.format(conditionBase * ratio)} / {tokenUnit}
            </div>
        );
    }
    if (!row.base_prices.length) return null;
    return (
        <details className="mt-1 text-xs">
            <summary className="cursor-pointer">{en ? 'Amounts' : '实际单价'}</summary>
            {row.base_prices.map((price) => (
                <div key={price.key} className="mt-1">
                    {price.label} ¥{formatCny.format(price.amount * ratio)} / {priceUnit(price.unit, en)}
                </div>
            ))}
        </details>
    );
}

export function PartnerModelPrices({
    endpoint,
    side,
    locale = 'zh',
    dark = false,
    allowWholesalePriceEdit = true,
    allowOwnerPriceEdit = true,
    onSaved,
}: {
    endpoint: string;
    side: Side;
    locale?: string;
    dark?: boolean;
    allowWholesalePriceEdit?: boolean;
    allowOwnerPriceEdit?: boolean;
    onSaved?: () => void;
}) {
    const en = locale === 'en';
    const adminEdit = side === 'wholesale';
    const showOwnerColumn = !adminEdit || allowOwnerPriceEdit;
    const [pricing, setPricing] = useState<PricingResponse>({ prices: [] });
    const { prices: rows, group_defaults: groupDefaults = [], group_comparisons, model_comparisons } = pricing;
    const [drafts, setDrafts] = useState<Record<string, string>>({});
    const [ownerDrafts, setOwnerDrafts] = useState<Record<string, string>>({});
    const [groupDrafts, setGroupDrafts] = useState<Record<string, string>>({});
    const [groupOwnerDrafts, setGroupOwnerDrafts] = useState<Record<string, string>>({});
    const [markupDrafts, setMarkupDrafts] = useState<Record<string, string>>({});
    const [group, setGroup] = useState('');
    const [category, setCategory] = useState<PricingCategory | ''>('');
    const [search, setSearch] = useState('');
    const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const [saved, setSaved] = useState(false);
    const groupHelpId = useId();
    const markupHelpId = useId();
    const disclosureId = useId();
    const field = side === 'retail' ? 'retail_ratio' : 'wholesale_ratio';
    const failure = en ? 'Unable to load prices.' : '价格加载失败。';
    const inputClass = `h-11 rounded-lg border px-3 text-sm outline-none transition focus-visible:ring-2 focus-visible:ring-navy/15 ${dark ? 'border-slate-600 bg-slate-700 text-white focus:border-slate-400' : 'border-portal-line bg-portal-panel text-portal-ink focus:border-navy'}`;
    const panelClass = dark ? 'border-slate-700 bg-slate-800' : 'border-portal-line bg-portal-panel';
    useEffect(() => {
        const controller = new AbortController();
        fetch(endpoint, { signal: controller.signal })
            .then(async (response) => {
                const data = await response.json();
                if (!response.ok) throw new Error(data.message || failure);
                setPricing(data);
            })
            .catch((reason: unknown) => {
                if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : failure);
            })
            .finally(() => {
                if (!controller.signal.aborted) setLoading(false);
            });
        return () => controller.abort();
    }, [endpoint, failure]);

    const defaultsByGroup = new Map(groupDefaults.map((row) => [row.group_key, row]));
    const markupField = adminEdit ? 'group_purchase_markups' : 'group_retail_markups';
    const groupMarkups = pricing[markupField] ?? [];
    const markupsByGroup = new Map(groupMarkups.map((row) => [row.group_key, row.markup_percent]));
    const comparisonsByGroup = new Map(group_comparisons?.map((row) => [row.group_key, row]));
    const comparisonsByCell = new Map(
        model_comparisons?.flatMap((row) =>
            row.cells.map((cell) => [cellId(row.group_key, row.model, cell.condition), cell] as const),
        ),
    );
    const groups = new Map(
        [...(group_comparisons ?? []), ...groupDefaults, ...rows].map((row) => [
            row.group_key,
            { name: row.billing_group ?? row.group_key, description: row.group_name },
        ]),
    );
    for (const row of groupMarkups) {
        if (!groups.has(row.group_key)) {
            groups.set(row.group_key, { name: row.billing_group ?? row.group_key, description: row.group_name });
        }
    }
    const groupsWithWholesale = new Set(
        rows
            .filter(
                (row) => row.supports_group_default && row.cells.some((cell) => cell.effective_wholesale_ratio != null),
            )
            .map((row) => row.group_key),
    );
    const query = search.trim().toLowerCase();
    const groupMatchesQuery = new Set(
        [...groups]
            .filter(([key, value]) =>
                query ? `${key} ${value.name} ${value.description}`.toLowerCase().includes(query) : false,
            )
            .map(([key]) => key),
    );
    const rowsByGroup = new Map<string, PartnerModelPricingRow[]>();
    for (const row of rows) {
        if (category && rowPricingCategory(row) !== category) continue;
        if (
            query &&
            !groupMatchesQuery.has(row.group_key) &&
            !`${row.model} ${row.display_name}`.toLowerCase().includes(query)
        )
            continue;
        const matches = rowsByGroup.get(row.group_key) ?? [];
        matches.push(row);
        rowsByGroup.set(row.group_key, matches);
    }
    const groupOverview = [...groups].filter(([key]) => {
        if (group && key !== group) return false;
        const hasRows = rowsByGroup.has(key);
        if (category && !hasRows) return false;
        return !query || hasRows || groupMatchesQuery.has(key);
    });
    const collectChanges = (edited: Record<string, string>, rateField: EditableRatio) =>
        rows.flatMap((row) =>
            row.cells.flatMap<ModelPriceChange>((cell) => {
                const id = cellId(row.group_key, row.model, cell.condition);
                if (edited[id] === undefined) return [];
                const saved = cell[rateField];
                const current = draftRatio(edited[id], null);
                const identity = { group_key: row.group_key, model: row.model, condition: cell.condition };
                const amountUnit = priceAmountUnit(row, rateField);
                if (amountUnit) {
                    const fixed = fixedPriceForField(cell, rateField);
                    const savedAmount = fixed.unit === amountUnit ? fixed.amount : null;
                    if (current === null ? saved === null && fixed.amount == null : current === savedAmount) return [];
                    const bases = priceAmountBases(row, cell);
                    const validFixedAmount =
                        current === null ||
                        (current > 0 &&
                            current < 1e12 &&
                            Number(current.toFixed(8)) === current &&
                            bases.length > 0 &&
                            bases.every(
                                (base) =>
                                    Number.isFinite(base) &&
                                    base > 0 &&
                                    current <= base * 100 &&
                                    Math.round((current / base) * 1e6) > 0,
                            ));
                    return [
                        {
                            ratio: current === null ? null : current / Math.min(...bases),
                            validFixedAmount,
                            payload:
                                current === null
                                    ? { ...identity, ratio: null }
                                    : { ...identity, ...fixedPricePayload(amountUnit, current) },
                        },
                    ];
                }
                if (rateField !== 'owner_ratio') {
                    return current === null && (saved !== null || fixedPriceForField(cell, rateField).amount != null)
                        ? [{ ratio: null, payload: { ...identity, ratio: null } }]
                        : [];
                }
                const priceBase = fixedCellBase(row, cell);
                const ratio = current === null || priceBase === null ? current : current / priceBase;
                if (ratio === saved || edited[id] === inputValue(saved, priceBase)) return [];
                return [
                    {
                        ratio,
                        payload:
                            priceBase === null
                                ? { ...identity, ratio }
                                : row.basis === 'image_resolution'
                                  ? { ...identity, price_cny_per_image: current }
                                  : { ...identity, price_cny_per_second: current },
                    },
                ];
            }),
        );
    const changes = adminEdit && !allowWholesalePriceEdit ? [] : collectChanges(drafts, field);
    const ownerChanges = adminEdit && allowOwnerPriceEdit ? collectChanges(ownerDrafts, 'owner_ratio') : [];
    const collectGroupChanges = (edited: Record<string, string>, rateField: EditableRatio) =>
        groupDefaults.flatMap((row) => {
            const ratio = draftRatio(edited[row.group_key], row[rateField]);
            return ratio === row[rateField] ? [] : [{ group_key: row.group_key, ratio }];
        });
    const groupChanges = adminEdit && !allowWholesalePriceEdit ? [] : collectGroupChanges(groupDrafts, field);
    const groupOwnerChanges =
        adminEdit && allowOwnerPriceEdit ? collectGroupChanges(groupOwnerDrafts, 'owner_ratio') : [];
    const editedMarkups = Object.entries(markupDrafts);
    const markupChanges =
        adminEdit && !allowWholesalePriceEdit
            ? []
            : editedMarkups.flatMap(([group_key, draft]) => {
                  const markup_percent = draftRatio(draft, null);
                  return markup_percent === (markupsByGroup.get(group_key) ?? null)
                      ? []
                      : [{ group_key, markup_percent }];
              });
    const invalidMarkupGroups = new Set(
        editedMarkups
            .filter(([, draft]) => {
                const value = draft.trim();
                return value !== '' && (!/^(?:\d+(?:\.\d{0,4})?|\.\d{1,4})$/.test(value) || Number(value) > 1000);
            })
            .map(([key]) => key),
    );
    const pendingMarkups = new Map(
        markupChanges
            .filter(({ group_key }) => !invalidMarkupGroups.has(group_key))
            .map(({ group_key, markup_percent }) => [group_key, markup_percent]),
    );
    const pendingPriceGroups = new Set([...pendingMarkups.keys(), ...changes.map(({ payload }) => payload.group_key)]);

    function groupMarkup(groupKey: string) {
        return pendingMarkups.has(groupKey)
            ? (pendingMarkups.get(groupKey) ?? null)
            : (markupsByGroup.get(groupKey) ?? null);
    }

    function automaticPrice(row: PartnerModelPricingRow, cell: PartnerPriceCell) {
        const percent = groupMarkup(row.group_key);
        if (percent == null || (usesConditionPrices(row) && cell.condition === '')) return null;
        if (!adminEdit) {
            return pendingMarkups.has(row.group_key)
                ? markupWholesaleRatio(cell.effective_wholesale_ratio, percent)
                : (cell.retail_markup_ratio ?? null);
        }
        if (!pendingMarkups.has(row.group_key))
            return (
                cell.purchase_markup_ratio ??
                (cell.wholesale_source === 'purchase_markup' ? cell.effective_wholesale_ratio : null)
            );
        const comparison = comparisonsByCell.get(cellId(row.group_key, row.model, cell.condition));
        return comparison && comparison.purchase_markup_eligible !== false
            ? purchaseMarkupRatio(row, cell.condition, comparison.purchase_prices, percent)
            : null;
    }

    const wholesalePricesByGroup = new Map<
        string,
        Array<{
            ratio: number | null;
            secondBase: number | null;
            basis: PartnerModelPricingRow['basis'];
            unit?: PriceUnit;
        }>
    >();
    for (const row of rows) {
        const amounts = wholesalePricesByGroup.get(row.group_key) ?? [];
        const unit = priceAmountUnit(row, 'wholesale_ratio');
        for (const cell of row.cells) {
            if (!cell.condition && usesConditionPrices(row)) continue;
            amounts.push({
                ratio: cell.effective_wholesale_ratio,
                secondBase: unit ? priceAmountBase(row, cell) : fixedCellBase(row, cell),
                basis: row.basis,
                unit,
            });
        }
        wholesalePricesByGroup.set(row.group_key, amounts);
    }

    const ownerPricesByGroup = new Map<
        string,
        Array<{
            ratio: number | null;
            secondBase: number | null;
            basis: PartnerModelPricingRow['basis'];
            unit?: PriceUnit;
        }>
    >();
    for (const row of rows) {
        const amounts = ownerPricesByGroup.get(row.group_key) ?? [];
        const unit = priceAmountUnit(row, 'wholesale_ratio');
        for (const cell of row.cells) {
            if (!cell.condition && usesConditionPrices(row)) continue;
            amounts.push({
                ratio: cell.effective_owner_ratio,
                secondBase: unit ? priceAmountBase(row, cell) : fixedCellBase(row, cell),
                basis: row.basis,
                unit,
            });
        }
        ownerPricesByGroup.set(row.group_key, amounts);
    }

    const pricesByGroup = new Map<
        string,
        Array<{
            ratio: number | null;
            secondBase: number | null;
            basis: PartnerModelPricingRow['basis'];
            unit?: PriceUnit;
        }>
    >();
    for (const row of rows) {
        const usesMarkup = groupMarkup(row.group_key) != null;
        const previewsRemoval = pendingMarkups.has(row.group_key) && !usesMarkup;
        if (!usesMarkup && !previewsRemoval) continue;
        const previousGroupRatio =
            previewsRemoval && row.supports_group_default
                ? draftRatio(groupDrafts[row.group_key], defaultsByGroup.get(row.group_key)?.[field] ?? null)
                : null;
        const modelCell = row.cells[0];
        const modelDraft = drafts[cellId(row.group_key, row.model, '')];
        const prices = pricesByGroup.get(row.group_key) ?? [];
        for (const cell of row.cells) {
            if (!cell.condition && usesConditionPrices(row)) continue;
            const amountUnit = priceAmountUnit(row, field);
            const cellBase = amountUnit ? priceAmountBase(row, cell) : fixedCellBase(row, cell);
            const cellDraft = drafts[cellId(row.group_key, row.model, cell.condition)];
            const cellRatio = manualCellRatio(row, cell, cellDraft, field);
            const blocked = blocksPriceInheritance(row, cell, cellDraft, modelCell, modelDraft, cellRatio, field);
            prices.push({
                ratio: blocked
                    ? null
                    : (cellRatio ??
                      (cell.condition ? inheritedModelRatio(row, modelCell, cell, modelDraft, field) : null) ??
                      automaticPrice(row, cell) ??
                      previousGroupRatio),
                secondBase: cellBase,
                basis: row.basis,
                unit: amountUnit,
            });
        }
        pricesByGroup.set(row.group_key, prices);
    }
    const changeCount =
        changes.length + ownerChanges.length + groupChanges.length + groupOwnerChanges.length + markupChanges.length;
    const invalidFixedPrice = changes.some((change) => change.validFixedAmount === false);
    const invalid =
        invalidFixedPrice ||
        [...changes, ...ownerChanges, ...groupChanges, ...groupOwnerChanges].some(({ ratio }) => {
            if (ratio === null) return false;
            const rounded = Math.round(ratio * 1e6) / 1e6;
            return !Number.isFinite(rounded) || rounded <= 0 || rounded > 100;
        });

    const belowCostOwnerChanges = ownerChanges.filter(({ ratio, payload }) => {
        const row = rows.find((entry) => entry.group_key === payload.group_key && entry.model === payload.model);
        const purchases = comparisonsByCell.get(
            cellId(payload.group_key, payload.model, payload.condition),
        )?.purchase_prices;
        return row !== undefined && sellsBelowPurchaseCost(row, payload.condition, purchases ?? [], ratio);
    });

    async function save() {
        if (
            belowCostOwnerChanges.length > 0 &&
            !window.confirm(
                en
                    ? `${belowCostOwnerChanges.length} self-use price(s) are below the upstream purchase price, so the partner's own calls will lose money. Save anyway?`
                    : `有 ${belowCostOwnerChanges.length} 项自用价低于上游采购价，代理本人调用会亏本。确定保存吗？`,
            )
        )
            return;
        setSaving(true);
        setError('');
        setSaved(false);
        try {
            const response = await fetch(endpoint, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ...(changes.length > 0 && { prices: changes.map((change) => change.payload) }),
                    ...(ownerChanges.length > 0 && { owner_prices: ownerChanges.map((change) => change.payload) }),
                    ...(groupChanges.length > 0 && { group_prices: groupChanges }),
                    ...(groupOwnerChanges.length > 0 && { owner_group_prices: groupOwnerChanges }),
                    ...(markupChanges.length > 0 && { [markupField]: markupChanges }),
                }),
            });
            const result = await response.json();
            if (!response.ok) {
                if (result.error === 'partner_pricing_sync_pending' && Array.isArray(result.prices)) {
                    setPricing(result);
                    setDrafts({});
                    setOwnerDrafts({});
                    setGroupDrafts({});
                    setGroupOwnerDrafts({});
                    setMarkupDrafts({});
                }
                throw new Error(result.message || (en ? 'Unable to save prices.' : '价格保存失败。'));
            }
            setPricing(result);
            setDrafts({});
            setOwnerDrafts({});
            setGroupDrafts({});
            setGroupOwnerDrafts({});
            setMarkupDrafts({});
            setSaved(true);
            onSaved?.();
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : en ? 'Unable to save prices.' : '价格保存失败。');
        } finally {
            setSaving(false);
        }
    }

    const wholesaleLabel = en ? 'Wholesale price' : '批发价';
    const retailLabel = en ? 'Retail price' : '零售价';
    const primaryLabel = adminEdit ? wholesaleLabel : retailLabel;
    const ownerLabel = en ? 'Self-use price' : '自用价';
    const purchaseLabel = en ? 'Purchase price' : '采购价';
    const markupLabel = adminEdit ? (en ? 'Purchase markup' : '采购加价') : en ? 'Retail markup' : '零售加价';
    const markupPreviewLabel = adminEdit
        ? en
            ? 'Estimated wholesale'
            : '预估批发价'
        : en
          ? 'Estimated retail'
          : '预估零售价';
    const markupSourceLabel = adminEdit
        ? en
            ? 'From purchase markup'
            : '按采购加价'
        : en
          ? 'From wholesale markup'
          : '按批发价加价';
    const markupAppliedLabel = adminEdit
        ? en
            ? 'Per model with markup applied'
            : '已启用采购加价'
        : en
          ? 'Retail markup applied'
          : '已启用零售加价';
    const platformLabel = en ? 'Platform retail price' : '主站售价';
    const partnerLabel = en ? 'Partner wholesale price' : '代理批发价';
    const partnerCustomerLabel = en ? 'Partner customer price' : '代理客户售价';
    const oppositeLabel = adminEdit ? partnerCustomerLabel : wholesaleLabel;
    const oppositeUnset = adminEdit ? (en ? 'Not set by partner' : '代理未设置') : '—';

    function renderModelPrices(groupRows: PartnerModelPricingRow[], name: string) {
        return (
            <div className={`w-0 min-w-full overflow-x-auto rounded-xl border ${panelClass}`}>
                <table className="w-max text-sm" aria-label={en ? `${name} model pricing` : `${name} 单模型定价`}>
                    <thead
                        className={`sticky top-0 z-[1] border-b text-left ${dark ? 'border-slate-700 bg-slate-700 text-slate-200' : 'border-portal-line bg-portal-soft text-portal-muted'}`}
                    >
                        <tr>
                            <th scope="col" className="p-3">
                                {en ? 'Model / tier' : '模型 / 档次'}
                            </th>
                            <th scope="col" className="p-3">
                                {en ? 'Condition' : '计费条件'}
                            </th>
                            <th scope="col" className="p-3">
                                {en ? 'Price basis' : '计价基准'}
                            </th>
                            {adminEdit && (
                                <>
                                    <th scope="col" className="p-3">
                                        {purchaseLabel}
                                    </th>
                                    <th scope="col" className="p-3">
                                        {platformLabel}
                                    </th>
                                </>
                            )}
                            <th scope="col" className="p-3">
                                {oppositeLabel}
                            </th>
                            <th scope="col" className="p-3">
                                {primaryLabel}
                            </th>
                            {showOwnerColumn && (
                                <th scope="col" className="p-3">
                                    {ownerLabel}
                                </th>
                            )}
                        </tr>
                    </thead>
                    {groupRows.map((row) => {
                        const groupName = row.billing_group;
                        const spec = row.sd_special_spec;
                        const specLabel = spec
                            ? `${spec.resolution} · ${
                                  {
                                      any: en ? 'With or without a reference video' : '支持有或无参考视频',
                                      with: en ? 'With a reference video' : '有参考视频',
                                      without: en ? 'Without a reference video' : '无参考视频',
                                  }[spec.reference]
                              }`
                            : null;
                        const modelCell = row.cells[0];
                        const modelId = cellId(row.group_key, row.model, '');
                        const groupRate = row.supports_group_default ? defaultsByGroup.get(row.group_key) : null;
                        const groupRatio = groupRate ? draftRatio(groupDrafts[row.group_key], groupRate[field]) : null;
                        const groupOwnerRatio = groupRate
                            ? draftRatio(groupOwnerDrafts[row.group_key], groupRate.owner_ratio)
                            : null;
                        const modelDraft = drafts[modelId];
                        const amountUnit = priceAmountUnit(row, field);
                        const groupOnly = !amountUnit;
                        const modelOwnerRatio = draftRatio(ownerDrafts[modelId], modelCell.owner_ratio);
                        const markupEnabled = groupMarkup(row.group_key) != null;
                        return (
                            <tbody
                                key={cellId(row.group_key, row.model, '')}
                                className="border-b border-portal-line last:border-0"
                            >
                                {row.cells.map((cell, index) => {
                                    const secondBase = fixedCellBase(row, cell);
                                    const priceBase = amountUnit ? priceAmountBase(row, cell) : secondBase;
                                    const secondUnit =
                                        row.basis === 'image_resolution'
                                            ? en
                                                ? 'CNY/request'
                                                : '元/次'
                                            : en
                                              ? 'CNY/s'
                                              : '元/秒';
                                    const inputUnit = amountUnit
                                        ? `${en ? 'CNY' : '元'}/${priceUnit(amountUnit, en)}`
                                        : secondBase !== null
                                          ? secondUnit
                                          : null;
                                    const id = cellId(row.group_key, row.model, cell.condition);
                                    const ratio = cell[field];
                                    const draft = drafts[id];
                                    const manualRatio = manualCellRatio(row, cell, draft, field);
                                    const blocked = blocksPriceInheritance(
                                        row,
                                        cell,
                                        draft,
                                        modelCell,
                                        modelDraft,
                                        manualRatio,
                                        field,
                                    );
                                    const unitChanged = hasChangedUnit(row, cell, draft, field);
                                    const autoRatio = blocked ? null : automaticPrice(row, cell);
                                    const modelRatio = inheritedModelRatio(row, modelCell, cell, modelDraft, field);
                                    const fixed = fixedPriceForField(cell, field);
                                    const ownAmount = fixed.unit === amountUnit ? (fixed.amount ?? null) : null;
                                    const legacyModelRatio = draft === undefined && ownAmount === null ? ratio : null;
                                    const inheritedGroupRatio =
                                        markupEnabled || (amountUnit && priceBase === null) ? null : groupRatio;
                                    const inherited = blocked
                                        ? null
                                        : ((cell.condition ? modelRatio : null) ?? inheritedGroupRatio);
                                    const inheritedSource = blocked
                                        ? null
                                        : cell.condition && modelRatio !== null
                                          ? 'model'
                                          : inheritedGroupRatio !== null
                                            ? 'group'
                                            : null;
                                    const hasManualPrice =
                                        draft === undefined
                                            ? ratio !== null || fixed.amount != null
                                            : draft.trim() !== '';
                                    const restoreLabel =
                                        inheritedSource === 'model'
                                            ? en
                                                ? 'Use model price'
                                                : '恢复跟随整模型'
                                            : en
                                              ? 'Use group pricing'
                                              : '恢复跟随分组';
                                    const priceRatio = blocked ? null : (manualRatio ?? inherited ?? autoRatio);
                                    const visiblePriceRatio = allowWholesalePriceEdit
                                        ? priceRatio
                                        : cell.effective_wholesale_ratio;
                                    const ownerDraft = ownerDrafts[id];
                                    const ownerInherited =
                                        (cell.condition ? modelOwnerRatio : null) ??
                                        groupOwnerRatio ??
                                        (adminEdit && allowWholesalePriceEdit
                                            ? priceRatio
                                            : cell.effective_wholesale_ratio);
                                    const ownerDraftPrice = draftRatio(ownerDraft, cell.owner_ratio);
                                    const ownerRatio =
                                        ownerDraft !== undefined && ownerDraftPrice !== null
                                            ? ownerDraftPrice / (secondBase ?? 1)
                                            : ownerDraftPrice;
                                    const ownerPrice = adminEdit
                                        ? (ownerRatio ?? ownerInherited)
                                        : cell.effective_owner_ratio;
                                    const comparison = comparisonsByCell.get(id);
                                    const conditionLabel = specLabel ?? cell.label;
                                    const accessibleLabel = `${row.display_name} ${groupName} ${conditionLabel}`;
                                    const opposite =
                                        side === 'retail'
                                            ? cell.effective_wholesale_ratio
                                            : cell.effective_retail_ratio;
                                    const allowed =
                                        side === 'wholesale' ||
                                        cell.effective_wholesale_ratio !== null ||
                                        (cell.condition === '' &&
                                            row.cells.some((variant) => variant.effective_wholesale_ratio !== null));
                                    const salePaused =
                                        (!usesConditionPrices(row) || cell.condition !== '') &&
                                        cell.effective_retail_ratio != null &&
                                        (cell.effective_wholesale_ratio == null ||
                                            cell.effective_retail_ratio < cell.effective_wholesale_ratio);
                                    return (
                                        <tr key={id} className="align-top">
                                            {index === 0 && (
                                                <th
                                                    rowSpan={row.cells.length}
                                                    scope="rowgroup"
                                                    className="p-3 text-left font-medium"
                                                >
                                                    <span className="block">{row.display_name}</span>
                                                    <span className="block font-mono text-xs opacity-70">
                                                        {row.model}
                                                    </span>
                                                    <BillingGroupLabel
                                                        name={groupName}
                                                        description={row.group_name}
                                                        className="block text-xs opacity-85"
                                                    />
                                                </th>
                                            )}
                                            <td className="p-3">
                                                {conditionLabel}
                                                {cell.route_ready === false && (
                                                    <span className="block text-xs text-amber-600 dark:text-amber-400">
                                                        {en ? 'Billing route pending' : '计费渠道待配置'}
                                                    </span>
                                                )}
                                                {salePaused && (
                                                    <span className="block text-xs text-amber-600 dark:text-amber-400">
                                                        {cell.effective_wholesale_ratio == null
                                                            ? en
                                                                ? 'Sales paused · wholesale price unavailable'
                                                                : '已暂停销售 · 批发价不可用'
                                                            : en
                                                              ? 'Sales paused · customer price below wholesale'
                                                              : '已暂停销售 · 客户售价低于批发价'}
                                                    </span>
                                                )}
                                            </td>
                                            <td className="p-3 text-xs">
                                                {cell.base_cny !== null ? (
                                                    `${row.basis === 'image_resolution' ? (en ? 'Base' : '基础价') : en ? 'Official' : '官价'} ¥${cell.base_cny} / ${priceUnit(row.basis === 'image_resolution' ? 'image' : 'million_tokens', en)}`
                                                ) : usesConditionPrices(row) ? (
                                                    en ? (
                                                        row.basis === 'image_resolution' ? (
                                                            'By resolution'
                                                        ) : (
                                                            'Official by condition'
                                                        )
                                                    ) : row.basis === 'image_resolution' ? (
                                                        '各分辨率基础价'
                                                    ) : (
                                                        '各条件官价'
                                                    )
                                                ) : secondBase !== null ? (
                                                    `¥${formatCny.format(secondBase)} / ${priceUnit('second', en)}`
                                                ) : (
                                                    <details>
                                                        <summary className="cursor-pointer">
                                                            {en ? 'Base pricing' : '基础价格'}
                                                        </summary>
                                                        {row.base_prices.map((base) => (
                                                            <div key={base.key} className="mt-1">
                                                                {base.label} ¥{base.amount} / {priceUnit(base.unit, en)}
                                                            </div>
                                                        ))}
                                                    </details>
                                                )}
                                            </td>
                                            {adminEdit && (
                                                <>
                                                    <td className="p-3 text-xs">
                                                        <ComparisonAmounts
                                                            amounts={comparison?.purchase_prices}
                                                            en={en}
                                                        />
                                                    </td>
                                                    <td className="p-3 text-xs">
                                                        <ComparisonAmounts
                                                            amounts={comparison?.platform_prices}
                                                            en={en}
                                                        />
                                                    </td>
                                                </>
                                            )}
                                            <td className="p-3">
                                                {secondBase === null ? (
                                                    <>
                                                        <div className="font-mono">{opposite ?? oppositeUnset}</div>
                                                        <PriceAmounts
                                                            row={row}
                                                            conditionBase={cell.base_cny}
                                                            ratio={opposite}
                                                            en={en}
                                                        />
                                                    </>
                                                ) : (
                                                    <div className="font-mono">
                                                        {opposite === null
                                                            ? oppositeUnset
                                                            : `${inputValue(opposite, secondBase)} ${secondUnit}`}
                                                    </div>
                                                )}
                                            </td>
                                            <td className="p-2">
                                                {allowWholesalePriceEdit && !groupOnly ? (
                                                    <>
                                                        <input
                                                            type="number"
                                                            step="any"
                                                            min="0"
                                                            max={
                                                                priceBase !== null
                                                                    ? priceBase * 100
                                                                    : amountUnit
                                                                      ? undefined
                                                                      : 100
                                                            }
                                                            aria-label={`${primaryLabel} ${accessibleLabel}${inputUnit ? ` (${inputUnit})` : ''}`}
                                                            className={`${inputClass} min-h-11 w-24 text-right font-mono disabled:opacity-50`}
                                                            disabled={!allowed || saving}
                                                            value={
                                                                draft ??
                                                                (amountUnit
                                                                    ? priceAmountInput(row, cell, field)
                                                                    : inputValue(ratio, priceBase))
                                                            }
                                                            placeholder={
                                                                inputValue(inherited ?? autoRatio, priceBase) || '—'
                                                            }
                                                            onChange={(event) => {
                                                                setDrafts((current) => ({
                                                                    ...current,
                                                                    [id]: event.target.value,
                                                                }));
                                                                setSaved(false);
                                                            }}
                                                        />
                                                        {hasManualPrice && (
                                                            <button
                                                                type="button"
                                                                aria-label={
                                                                    unitChanged || legacyModelRatio !== null
                                                                        ? undefined
                                                                        : `${restoreLabel} ${primaryLabel} ${accessibleLabel}`
                                                                }
                                                                className="mt-1 flex min-h-9 items-center gap-1 whitespace-nowrap text-xs underline underline-offset-2 hover:text-indigo-600 focus-visible:outline-2 disabled:opacity-50 dark:hover:text-indigo-300"
                                                                disabled={saving}
                                                                onClick={() => {
                                                                    setDrafts((current) => ({ ...current, [id]: '' }));
                                                                    setSaved(false);
                                                                }}
                                                            >
                                                                {unitChanged ? (
                                                                    en ? (
                                                                        'Clear previous unit price'
                                                                    ) : (
                                                                        '清除旧计价单位单价'
                                                                    )
                                                                ) : legacyModelRatio === null ? (
                                                                    <>
                                                                        <RotateCcw
                                                                            className="size-3.5"
                                                                            aria-hidden="true"
                                                                        />
                                                                        {restoreLabel}
                                                                    </>
                                                                ) : en ? (
                                                                    `Clear legacy ${legacyModelRatio}×`
                                                                ) : (
                                                                    `清除旧倍率 ${legacyModelRatio}×`
                                                                )}
                                                            </button>
                                                        )}
                                                        {blocked && (
                                                            <span className="mt-1 block text-xs text-amber-600 dark:text-amber-400">
                                                                {en
                                                                    ? 'Unit changed · price needs updating'
                                                                    : '计价单位已变更，需重新设置'}
                                                            </span>
                                                        )}
                                                        {!hasManualPrice && inheritedSource !== null && (
                                                            <span className="mt-1 block whitespace-nowrap text-xs">
                                                                {inheritedSource === 'model'
                                                                    ? en
                                                                        ? 'Model price'
                                                                        : '继承整模型'
                                                                    : en
                                                                      ? 'Group default'
                                                                      : '继承分组'}
                                                            </span>
                                                        )}
                                                        {autoRatio !== null &&
                                                            !hasManualPrice &&
                                                            inherited === null && (
                                                                <span className="mt-1 block whitespace-nowrap text-xs">
                                                                    {pendingPriceGroups.has(row.group_key)
                                                                        ? markupPreviewLabel
                                                                        : markupSourceLabel}
                                                                </span>
                                                            )}
                                                        {inputUnit ? (
                                                            <span className="mt-1 block whitespace-nowrap text-xs opacity-80">
                                                                {inputUnit}
                                                            </span>
                                                        ) : (
                                                            <PriceAmounts
                                                                row={row}
                                                                conditionBase={cell.base_cny}
                                                                ratio={priceRatio}
                                                                en={en}
                                                            />
                                                        )}
                                                    </>
                                                ) : (
                                                    <div className="font-mono">
                                                        {amountUnit && ownAmount !== null
                                                            ? `${ownAmount} ${inputUnit}`
                                                            : priceBase === null
                                                              ? (visiblePriceRatio ?? '—')
                                                              : visiblePriceRatio == null
                                                                ? '—'
                                                                : `${inputValue(visiblePriceRatio, priceBase)} ${inputUnit}`}
                                                        {priceBase === null && (
                                                            <PriceAmounts
                                                                row={row}
                                                                conditionBase={cell.base_cny}
                                                                ratio={visiblePriceRatio}
                                                                en={en}
                                                            />
                                                        )}
                                                        {groupOnly && allowWholesalePriceEdit && (
                                                            <>
                                                                <span className="mt-1 block text-xs">
                                                                    {unitChanged
                                                                        ? en
                                                                            ? 'Unit changed · price needs updating'
                                                                            : '计价单位已变更，需重新设置'
                                                                        : hasManualPrice
                                                                          ? en
                                                                              ? 'Legacy model pricing'
                                                                              : '旧单模型定价'
                                                                          : en
                                                                            ? 'Group pricing'
                                                                            : '按分组定价'}
                                                                </span>
                                                                {hasManualPrice && (
                                                                    <button
                                                                        type="button"
                                                                        className="mt-1 block whitespace-nowrap text-xs underline"
                                                                        disabled={saving}
                                                                        onClick={() => {
                                                                            setDrafts((current) => ({
                                                                                ...current,
                                                                                [id]: '',
                                                                            }));
                                                                            setSaved(false);
                                                                        }}
                                                                    >
                                                                        {en
                                                                            ? 'Clear legacy override'
                                                                            : '清除旧单模型价格'}
                                                                    </button>
                                                                )}
                                                            </>
                                                        )}
                                                    </div>
                                                )}
                                            </td>
                                            {showOwnerColumn && (
                                                <td className="p-2">
                                                    {adminEdit ? (
                                                        <input
                                                            type="number"
                                                            step="any"
                                                            min="0"
                                                            max={secondBase === null ? 100 : secondBase * 100}
                                                            aria-label={`${ownerLabel} ${accessibleLabel}${secondBase === null ? '' : ` (${secondUnit})`}`}
                                                            className={`${inputClass} min-h-11 w-24 text-right font-mono disabled:opacity-50`}
                                                            disabled={saving}
                                                            value={
                                                                ownerDraft ?? inputValue(cell.owner_ratio, secondBase)
                                                            }
                                                            placeholder={inputValue(ownerInherited, secondBase) || '—'}
                                                            onChange={(event) => {
                                                                setOwnerDrafts((current) => ({
                                                                    ...current,
                                                                    [id]: event.target.value,
                                                                }));
                                                                setSaved(false);
                                                            }}
                                                        />
                                                    ) : (
                                                        <div className="font-mono">
                                                            {secondBase === null
                                                                ? (ownerPrice ?? '—')
                                                                : ownerPrice === null
                                                                  ? '—'
                                                                  : `${inputValue(ownerPrice, secondBase)} ${secondUnit}`}
                                                        </div>
                                                    )}
                                                    {secondBase === null ? (
                                                        <PriceAmounts
                                                            row={row}
                                                            conditionBase={cell.base_cny}
                                                            ratio={ownerPrice}
                                                            en={en}
                                                        />
                                                    ) : (
                                                        adminEdit && (
                                                            <span className="mt-1 block text-xs opacity-80">
                                                                {secondUnit}
                                                            </span>
                                                        )
                                                    )}
                                                </td>
                                            )}
                                        </tr>
                                    );
                                })}
                            </tbody>
                        );
                    })}
                </table>
            </div>
        );
    }

    return (
        <section className="space-y-3">
            <div
                className={`sticky top-0 z-20 flex flex-col gap-3 rounded-xl border p-3 shadow-sm backdrop-blur sm:flex-row sm:items-center sm:justify-between ${panelClass}`}
            >
                <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row">
                    <select
                        aria-label={en ? 'Billing type' : '计费类型'}
                        className={`${inputClass} w-full sm:w-auto sm:min-w-44`}
                        value={category}
                        onChange={(event) => {
                            setCategory(event.target.value as PricingCategory | '');
                            setGroup('');
                        }}
                    >
                        <option value="">{en ? 'All billing types' : '全部计费类型'}</option>
                        {PRICING_CATEGORIES.filter((value) =>
                            rows.some((row) => rowPricingCategory(row) === value),
                        ).map((value) => (
                            <option key={value} value={value}>
                                {pricingCategoryLabel(value, en)}
                            </option>
                        ))}
                    </select>
                    <BillingGroupSelect
                        ariaLabel={en ? 'Tier' : '档次'}
                        value={group}
                        onValueChange={setGroup}
                        className={`${inputClass} w-full sm:w-auto sm:min-w-40`}
                        dark={dark}
                        options={[
                            { value: '', name: en ? 'All tiers' : '全部档次' },
                            ...[...groups]
                                .filter(
                                    ([key]) =>
                                        !category ||
                                        rows.some(
                                            (row) => row.group_key === key && rowPricingCategory(row) === category,
                                        ),
                                )
                                .map(([key, { name, description }]) => ({
                                    value: key,
                                    name,
                                    description,
                                })),
                        ]}
                    />
                    <label className="relative">
                        <Search
                            size={15}
                            className="pointer-events-none absolute left-3 top-3 opacity-60"
                            aria-hidden
                        />
                        <input
                            type="search"
                            aria-label={en ? 'Search models or groups' : '搜索模型或分组'}
                            placeholder={en ? 'Search models or groups' : '搜索模型或分组'}
                            className={`${inputClass} w-full pl-9 sm:w-52`}
                            value={search}
                            onChange={(event) => setSearch(event.target.value)}
                        />
                    </label>
                </div>
                <button
                    type="button"
                    onClick={save}
                    disabled={!changeCount || changeCount > 100 || invalid || invalidMarkupGroups.size > 0 || saving}
                    className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-lg bg-brand-accent px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:brightness-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-accent disabled:cursor-not-allowed disabled:opacity-50"
                >
                    <Save size={15} aria-hidden />
                    {saving ? (en ? 'Saving…' : '保存中…') : en ? 'Save' : '保存'}
                    {changeCount > 0 && (
                        <span className="rounded-full bg-white/20 px-2 py-0.5 text-xs tabular-nums">{changeCount}</span>
                    )}
                </button>
            </div>
            {error && (
                <p
                    role="alert"
                    className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
                >
                    {error}
                </p>
            )}
            {saved && (
                <p
                    role="status"
                    className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300"
                >
                    {en ? 'Prices saved.' : '价格已保存。'}
                </p>
            )}
            {invalid && (
                <p
                    role="alert"
                    className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
                >
                    {invalidFixedPrice
                        ? en
                            ? 'Enter a positive unit price up to 100 times each applicable base price, with up to eight decimal places.'
                            : '请输入大于 0 且不超过各适用基准价 100 倍的实际单价，最多八位小数。'
                        : en
                          ? 'Enter a positive price up to 100 times the base price, or a multiplier in the same range.'
                          : '请输入大于 0 且不超过基准价 100 倍的单价，或大于 0 且不超过 100 的倍率。'}
                </p>
            )}
            {belowCostOwnerChanges.length > 0 && (
                <p
                    role="alert"
                    className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
                >
                    {en
                        ? `${belowCostOwnerChanges.length} self-use price(s) are below the upstream purchase price. The partner's own calls will lose money; you will be asked to confirm when saving.`
                        : `有 ${belowCostOwnerChanges.length} 项自用价低于上游采购价，代理本人调用会亏本，保存时需要确认。`}
                </p>
            )}
            {invalidMarkupGroups.size > 0 && (
                <p
                    role="alert"
                    className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
                >
                    {en
                        ? `Enter a ${markupLabel.toLowerCase()} from 0% to 1,000% with up to four decimal places.`
                        : `${markupLabel}须在 0% 至 1000% 之间，最多四位小数。`}
                </p>
            )}
            {changeCount > 100 && (
                <p
                    role="alert"
                    className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
                >
                    {en ? 'Save up to 100 changes at a time.' : '每次最多保存 100 项改动。'}
                </p>
            )}
            {adminEdit && pricing.comparison_unavailable && (
                <p
                    role="status"
                    className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
                >
                    {en
                        ? 'Purchase and platform prices are temporarily unavailable.'
                        : '暂时无法读取采购价和主站售价。'}
                </p>
            )}
            {groupOverview.length > 0 && (
                <section className={`overflow-hidden rounded-2xl border shadow-sm ${panelClass}`}>
                    <header
                        className={`flex flex-col gap-1 border-b px-4 py-4 sm:px-5 ${dark ? 'border-slate-700' : 'border-portal-line'}`}
                    >
                        <h3 className={`text-base font-semibold ${dark ? 'text-slate-100' : 'text-portal-ink'}`}>
                            {en ? 'Group pricing' : '分组定价'}
                        </h3>
                        {groupDefaults.length > 0 && (
                            <p
                                id={groupHelpId}
                                className={`text-sm leading-6 ${dark ? 'text-slate-400' : 'text-portal-muted'}`}
                            >
                                {adminEdit
                                    ? en
                                        ? 'Group prices provide the default. A model price overrides it, and a condition price overrides the model price.'
                                        : '分组价格作为默认值。单模型价格优先于分组，单规格价格优先于单模型。'
                                    : en
                                      ? 'Group prices provide the default. Model and condition prices override them.'
                                      : '分组价格作为默认值。单模型或单规格价格优先，留空时恢复继承。'}
                            </p>
                        )}
                        {category && (
                            <p className={`text-sm ${dark ? 'text-slate-300' : 'text-portal-ink'}`}>
                                {en
                                    ? 'A group pricing change applies to every model in that group.'
                                    : '分组定价修改会影响该组全部模型。'}
                            </p>
                        )}
                        {pricing.pending_tenant_count != null && pricing.pending_tenant_count > 0 && (
                            <p
                                role="status"
                                className="mt-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
                            >
                                {pricing.pending_tenant_count}{' '}
                                {en
                                    ? 'partners are waiting for price synchronization. Requests remain paused until synchronization succeeds.'
                                    : '个代理等待价格同步。同步完成前，这些代理无法接收新请求。'}
                            </p>
                        )}
                        <p
                            id={markupHelpId}
                            className={`text-sm leading-6 ${dark ? 'text-slate-400' : 'text-portal-muted'}`}
                        >
                            {adminEdit
                                ? en
                                    ? 'Purchase markup recalculates with eligible purchase prices. Clear a model or condition override to inherit again.'
                                    : '采购加价只作用于有采购价且未单独定价的模型或规格，并随采购价重算。清空单独价格即可恢复继承。'
                                : en
                                  ? 'Retail markup follows your wholesale price. A manual model or condition price takes precedence.'
                                  : '零售加价跟随批发价计算。手动设置的单模型或规格价格优先。'}
                        </p>
                    </header>
                    <div className="overflow-x-auto">
                        <table
                            className="w-full min-w-max text-left text-sm"
                            aria-label={en ? 'Group pricing' : '分组定价'}
                        >
                            <thead
                                className={`border-b ${dark ? 'border-slate-700 bg-slate-700 text-slate-200' : 'border-portal-line bg-portal-soft text-portal-muted'}`}
                            >
                                <tr>
                                    <th scope="col" className="p-3">
                                        {en ? 'Group' : '分组'}
                                    </th>
                                    {adminEdit && (
                                        <>
                                            <th scope="col" className="p-3">
                                                {purchaseLabel}
                                            </th>
                                            <th scope="col" className="whitespace-nowrap p-3">
                                                {markupLabel}
                                            </th>
                                            <th scope="col" className="p-3">
                                                {platformLabel}
                                            </th>
                                        </>
                                    )}
                                    <th scope="col" className="p-3">
                                        {partnerLabel}
                                    </th>
                                    {!adminEdit && (
                                        <>
                                            <th scope="col" className="whitespace-nowrap p-3">
                                                {markupLabel}
                                            </th>
                                            <th scope="col" className="p-3">
                                                {primaryLabel}
                                            </th>
                                        </>
                                    )}
                                    {showOwnerColumn && (
                                        <th scope="col" className="p-3">
                                            {ownerLabel}
                                        </th>
                                    )}
                                </tr>
                            </thead>
                            <tbody>
                                {groupOverview.map(([key, { name, description }]) => {
                                    const rates = defaultsByGroup.get(key);
                                    const comparison = comparisonsByGroup.get(key);
                                    const groupRows = rowsByGroup.get(key) ?? [];
                                    const expanded = expandedGroups[key] === true;
                                    const panelId = `${disclosureId}-${encodeURIComponent(key)}`;
                                    const byModel = en ? 'By model' : '按模型';
                                    const usesMarkup = groupMarkup(key) != null;
                                    const previewsRemoval = !adminEdit && pendingMarkups.has(key) && !usesMarkup;
                                    const modelPrices = pricesByGroup.get(key) ?? [];
                                    const groupRatio = draftRatio(groupDrafts[key], rates?.[field] ?? null);
                                    const selfUse = rates?.owner_ratio ?? null;
                                    const wholesale = rates?.wholesale_ratio ?? null;
                                    const allowRetail = groupsWithWholesale.has(key) || rates?.retail_ratio != null;
                                    const groupInput = (
                                        <input
                                            type="number"
                                            step="any"
                                            min="0"
                                            max="100"
                                            aria-label={`${name} ${adminEdit ? partnerLabel : primaryLabel}`}
                                            aria-describedby={groupHelpId}
                                            className={`${inputClass} min-h-11 w-24 text-right font-mono disabled:opacity-50`}
                                            disabled={saving || (!adminEdit && !allowRetail)}
                                            value={groupDrafts[key] ?? inputValue(rates?.[field] ?? null, null)}
                                            placeholder="—"
                                            onChange={(event) => {
                                                setGroupDrafts((current) => ({
                                                    ...current,
                                                    [key]: event.target.value,
                                                }));
                                                setSaved(false);
                                            }}
                                        />
                                    );
                                    const markupInput = (
                                        <div className="flex items-center gap-1">
                                            <input
                                                type="text"
                                                inputMode="decimal"
                                                aria-label={`${name} ${markupLabel} (%)`}
                                                aria-describedby={markupHelpId}
                                                aria-invalid={invalidMarkupGroups.has(key)}
                                                className={`${inputClass} min-h-11 w-24 text-right font-mono disabled:opacity-50`}
                                                disabled={saving}
                                                value={
                                                    markupDrafts[key] ??
                                                    inputValue(markupsByGroup.get(key) ?? null, null)
                                                }
                                                placeholder="—"
                                                onChange={(event) => {
                                                    setMarkupDrafts((current) => ({
                                                        ...current,
                                                        [key]: event.target.value,
                                                    }));
                                                    setSaved(false);
                                                }}
                                            />
                                            <span aria-hidden="true">%</span>
                                        </div>
                                    );
                                    const pricingSummary = (
                                        <>
                                            <div aria-live="polite">
                                                <ModelPriceSummary prices={modelPrices} en={en} />
                                                <span className="mt-1 block whitespace-nowrap text-xs opacity-80">
                                                    {pendingPriceGroups.has(key)
                                                        ? markupPreviewLabel
                                                        : markupAppliedLabel}
                                                </span>
                                            </div>
                                            {allowWholesalePriceEdit && rates && (
                                                <details className="mt-2 text-xs">
                                                    <summary className="cursor-pointer whitespace-nowrap">
                                                        {en ? 'Manual group rate' : '手填分组倍率'}
                                                    </summary>
                                                    <div className="mt-1">{groupInput}</div>
                                                    <div className="mt-1">
                                                        {en
                                                            ? 'Applies when the markup field is blank.'
                                                            : `${markupLabel}留空后生效。`}
                                                    </div>
                                                </details>
                                            )}
                                        </>
                                    );
                                    return (
                                        <Fragment key={key}>
                                            <tr className="border-b border-portal-line last:border-0">
                                                <th scope="row" className="p-3 font-medium">
                                                    <BillingGroupLabel name={name} description={description} />
                                                    {groupRows.length > 0 ? (
                                                        <button
                                                            type="button"
                                                            aria-expanded={expanded}
                                                            aria-controls={panelId}
                                                            aria-label={
                                                                en
                                                                    ? `${name} model pricing (${groupRows.length})`
                                                                    : `${name} 单模型定价（${groupRows.length}）`
                                                            }
                                                            className="mt-1 inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded text-xs font-medium underline underline-offset-2 focus-visible:outline-2"
                                                            onClick={() => {
                                                                setExpandedGroups((current) => ({
                                                                    ...current,
                                                                    [key]: !current[key],
                                                                }));
                                                            }}
                                                        >
                                                            <ChevronDown
                                                                size={14}
                                                                className={expanded ? 'rotate-180' : undefined}
                                                                aria-hidden
                                                            />
                                                            {expanded
                                                                ? en
                                                                    ? 'Hide model prices'
                                                                    : '收起单模型定价'
                                                                : en
                                                                  ? 'Show model prices'
                                                                  : '展开单模型定价'}
                                                            <span className="tabular-nums">({groupRows.length})</span>
                                                        </button>
                                                    ) : (
                                                        <span className="mt-1 block text-xs font-normal opacity-75">
                                                            {en ? 'No models to price' : '暂无模型可定价'}
                                                        </span>
                                                    )}
                                                </th>
                                                {adminEdit && (
                                                    <>
                                                        <td className="p-3">
                                                            {comparison?.purchase_image_range ? (
                                                                <GroupSecondRange
                                                                    range={comparison.purchase_image_range}
                                                                    unit={priceUnit('image', en)}
                                                                />
                                                            ) : comparison?.purchase_second_range ? (
                                                                <GroupSecondRange
                                                                    range={comparison.purchase_second_range}
                                                                    unit={priceUnit('second', en)}
                                                                />
                                                            ) : comparison?.purchase_ratio == null ? (
                                                                groupRows.some((row) =>
                                                                    row.cells.some(
                                                                        (cell) =>
                                                                            comparisonsByCell.get(
                                                                                cellId(key, row.model, cell.condition),
                                                                            )?.purchase_prices.length,
                                                                    ),
                                                                ) ? (
                                                                    byModel
                                                                ) : (
                                                                    '—'
                                                                )
                                                            ) : (
                                                                <GroupRatio value={comparison.purchase_ratio} />
                                                            )}
                                                        </td>
                                                        <td className="p-3">
                                                            {allowWholesalePriceEdit
                                                                ? markupInput
                                                                : markupsByGroup.get(key) == null
                                                                  ? '—'
                                                                  : `${markupsByGroup.get(key)}%`}
                                                        </td>
                                                        <td className="p-3">
                                                            {comparison?.platform_image_range ? (
                                                                <GroupSecondRange
                                                                    range={comparison.platform_image_range}
                                                                    unit={priceUnit('image', en)}
                                                                />
                                                            ) : comparison?.platform_second_range ? (
                                                                <GroupSecondRange
                                                                    range={comparison.platform_second_range}
                                                                    unit={priceUnit('second', en)}
                                                                />
                                                            ) : comparison?.platform_ratio == null ? (
                                                                groupRows.some((row) =>
                                                                    row.cells.some(
                                                                        (cell) =>
                                                                            comparisonsByCell.get(
                                                                                cellId(key, row.model, cell.condition),
                                                                            )?.platform_prices.length,
                                                                    ),
                                                                ) ? (
                                                                    byModel
                                                                ) : (
                                                                    '—'
                                                                )
                                                            ) : (
                                                                <GroupRatio value={comparison.platform_ratio} />
                                                            )}
                                                        </td>
                                                    </>
                                                )}
                                                <td className="p-3">
                                                    {adminEdit && allowWholesalePriceEdit ? (
                                                        usesMarkup ? (
                                                            pricingSummary
                                                        ) : rates ? (
                                                            groupInput
                                                        ) : groupRows.length > 0 ? (
                                                            byModel
                                                        ) : (
                                                            '—'
                                                        )
                                                    ) : (
                                                        <ModelPriceSummary
                                                            prices={wholesalePricesByGroup.get(key) ?? []}
                                                            en={en}
                                                        />
                                                    )}
                                                </td>
                                                {!adminEdit && (
                                                    <>
                                                        <td className="p-3">{markupInput}</td>
                                                        <td className="p-3">
                                                            {usesMarkup || previewsRemoval
                                                                ? pricingSummary
                                                                : rates
                                                                  ? groupInput
                                                                  : groupRows.length > 0
                                                                    ? byModel
                                                                    : '—'}
                                                        </td>
                                                    </>
                                                )}
                                                {showOwnerColumn && (
                                                    <td className="p-3">
                                                        {adminEdit && rates ? (
                                                            <input
                                                                type="number"
                                                                step="any"
                                                                min="0"
                                                                max="100"
                                                                aria-label={`${name} ${ownerLabel}`}
                                                                aria-describedby={groupHelpId}
                                                                className={`${inputClass} min-h-11 w-24 text-right font-mono disabled:opacity-50`}
                                                                disabled={saving}
                                                                value={
                                                                    groupOwnerDrafts[key] ?? inputValue(selfUse, null)
                                                                }
                                                                placeholder={
                                                                    (usesMarkup
                                                                        ? en
                                                                            ? 'Inherit wholesale'
                                                                            : '继承批发价'
                                                                        : inputValue(groupRatio, null)) || '—'
                                                                }
                                                                onChange={(event) => {
                                                                    setGroupOwnerDrafts((current) => ({
                                                                        ...current,
                                                                        [key]: event.target.value,
                                                                    }));
                                                                    setSaved(false);
                                                                }}
                                                            />
                                                        ) : selfUse != null || wholesale != null ? (
                                                            <GroupRatio value={selfUse ?? wholesale} />
                                                        ) : (
                                                            <ModelPriceSummary
                                                                prices={ownerPricesByGroup.get(key) ?? []}
                                                                en={en}
                                                            />
                                                        )}
                                                    </td>
                                                )}
                                            </tr>
                                            {groupRows.length > 0 && (
                                                <tr
                                                    hidden={!expanded}
                                                    className={`border-b last:border-0 ${dark ? 'border-slate-700' : 'border-portal-line'}`}
                                                >
                                                    <td
                                                        colSpan={adminEdit ? (showOwnerColumn ? 6 : 5) : 5}
                                                        className="p-3 pt-1"
                                                    >
                                                        <div id={panelId}>
                                                            {expanded && renderModelPrices(groupRows, name)}
                                                        </div>
                                                    </td>
                                                </tr>
                                            )}
                                        </Fragment>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                </section>
            )}
            {adminEdit && allowOwnerPriceEdit && (
                <p className="rounded-lg bg-portal-soft px-3 py-2 text-sm text-portal-muted">
                    {en
                        ? 'The partner pays the self-use price for their own requests. A blank price inherits the applicable self-use default, then the wholesale price.'
                        : '代理本人调用按自用价扣费。留空时继承适用的默认自用价，再沿用批发价。'}
                </p>
            )}
            {loading ? (
                <p role="status" className={`rounded-xl border px-4 py-6 text-center text-sm ${panelClass}`}>
                    {en ? 'Loading prices…' : '正在加载价格…'}
                </p>
            ) : (
                !groupOverview.length && (
                    <p className={`rounded-xl border px-4 py-8 text-center text-sm ${panelClass}`}>
                        {en
                            ? 'No matching models. Adjust the filters or search term.'
                            : '没有匹配的模型，请调整筛选条件或搜索词。'}
                    </p>
                )
            )}
        </section>
    );
}
