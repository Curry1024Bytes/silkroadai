'use client';

import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw, RotateCcw, Search } from 'lucide-react';
import { pricingNumberFromInput, pricingNumberInput } from '@/components/admin/pricing-number-input';
import { PRICING_CATEGORIES, pricingCategoryLabel, type PricingCategory } from '@/lib/pricing-categories';
import { categorizeByType } from '@/lib/models/categorize';
import {
    PLAZA_MODEL_TYPE_FILTERS,
    plazaModelTypeFilterForType,
    type PlazaModelTypeFilter,
} from '@/lib/models/plaza-type-filter';
import type {
    ClassifiedGroup,
    ClassifiedPriceRow,
    ClassifiedRowEdit,
    ClassifiedGroupEdit,
    ClassifiedView,
} from '@/lib/admin/pricing-classified-types';

type Props = { isDark: boolean; en: boolean; initialCategory?: PricingCategory };
type RowDraft = { purchase?: string; retail?: string; convert_to_image?: true };
type GroupDraft = Partial<Record<'purchase_rate' | 'retail_rate' | 'markup_percent', string>>;
type Drafts = Record<string, RowDraft>;
type GroupDrafts = Record<string, GroupDraft>;
type SaveFeedback = { groupId: string; kind: 'success' | 'error'; message: string };
type View = ClassifiedView;
type Filter = PricingCategory | 'all';
const endpoint = '/api/admin/pricing/classified';

function validPrice(value: string, original?: number | null, max = 1_000_000): number | null {
    const number = pricingNumberFromInput(value, original ?? undefined);
    return number !== null && number > 0 && number <= max && Number(number.toFixed(8)) === number ? number : null;
}

function localizedUnit(unit: ClassifiedPriceRow['unit'], en: boolean) {
    const labels = {
        million_tokens: en ? '¥/1M tokens' : '元/百万 Token',
        second: en ? '¥/sec' : '元/秒',
        image: en ? '¥/request' : '元/次',
        call: en ? '¥/request' : '元/次',
    };
    return labels[unit];
}

function money(value: number | null) {
    return value === null ? '—' : `¥${pricingNumberInput(value)}`;
}

function priceRange(values: Array<number | null>) {
    const amounts = values.filter((value): value is number => value !== null);
    if (!amounts.length) return '—';
    const min = Math.min(...amounts);
    const max = Math.max(...amounts);
    return min === max ? money(min) : `${money(min)}–${money(max)}`;
}

function margin(purchase: number | null, retail: number | null) {
    if (purchase === null || retail === null || retail <= 0) return '—';
    return `${(((retail - purchase) / retail) * 100).toFixed(1)}%`;
}

function markupAmount(purchase: number, percent: number) {
    return Number((purchase * (1 + percent / 100)).toFixed(8));
}

function groupRateValue(group: ClassifiedGroup, draft: GroupDraft | undefined, field: 'purchase_rate' | 'retail_rate') {
    const edited = draft?.[field];
    return edited === undefined ? group[field] : validPrice(edited, group[field], 1000);
}

function markupPercent(group: ClassifiedGroup, draft?: GroupDraft): number | null {
    const edited = draft?.markup_percent;
    if (edited === undefined) return group.markup_percent;
    if (!edited.trim()) return null;
    const value = Number(edited);
    return Number.isFinite(value) && value >= 0 && value <= 1000 && Number(value.toFixed(4)) === value ? value : null;
}

function purchaseValue(row: ClassifiedPriceRow, draft?: RowDraft): number | null {
    return draft?.purchase === undefined
        ? row.purchase
        : !draft.purchase.trim()
          ? row.recorded_purchase
          : validPrice(draft.purchase, row.purchase);
}

type RetailInheritance = 'model' | 'markup' | null;

function wholeModelPrice(row: ClassifiedPriceRow, group: ClassifiedGroup, drafts: Drafts) {
    const whole =
        !row.is_whole_model &&
        group.rows.find((candidate) => candidate.is_whole_model && candidate.model === row.model);
    if (!whole) return { amount: null, changed: false };
    const value = drafts[whole.id]?.retail;
    return {
        amount: value === undefined ? whole.retail : validPrice(value, whole.retail),
        changed: value !== undefined,
    };
}

function retailPricing(
    row: ClassifiedPriceRow,
    group: ClassifiedGroup,
    drafts: Drafts,
    markup: number | null,
    markupChanged: boolean,
): {
    amount: number | null;
    inherited: RetailInheritance;
    preview: boolean;
} {
    const draft = drafts[row.id];
    if (draft?.retail?.trim()) return { amount: validPrice(draft.retail, row.retail), inherited: null, preview: true };
    if (row.is_whole_model)
        return {
            amount: draft?.retail === '' ? null : row.retail,
            inherited: null,
            preview: draft?.retail !== undefined,
        };
    if (draft?.retail === undefined && row.retail_source === 'manual')
        return { amount: row.retail, inherited: null, preview: false };
    const whole = wholeModelPrice(row, group, drafts);
    const preview = markupChanged || !!draft || whole.changed || !!row.pending_image_conversion;
    if (whole.amount !== null) return { amount: preview ? whole.amount : row.retail, inherited: 'model', preview };
    const purchase = purchaseValue(row, draft);
    if (markup !== null && row.can_edit_retail && purchase !== null) {
        return { amount: preview ? markupAmount(purchase, markup) : row.retail, inherited: 'markup', preview };
    }
    return { amount: row.retail, inherited: null, preview };
}

function sourceLabel(
    row: ClassifiedPriceRow,
    field: 'purchase' | 'retail',
    draft: RowDraft | undefined,
    inherited: RetailInheritance,
    preview: boolean,
    en: boolean,
) {
    if (field === 'retail' && inherited === 'model')
        return preview ? (en ? 'Whole model preview' : '整模型单价预估') : en ? 'Whole model price' : '继承整模型';
    if (field === 'retail' && inherited === 'markup')
        return preview ? (en ? 'Group markup preview' : '分组加价预估') : en ? 'Group markup' : '按采购加价';
    const source = field === 'purchase' ? row.purchase_source : row.retail_source;
    if (draft?.[field]?.trim() || (source === 'manual' && draft?.[field] === undefined))
        return field === 'retail' ? (en ? 'Fixed price' : '固定价') : en ? 'Manual price' : '手填单价';
    if (field === 'purchase')
        return source === 'recorded' || row.recorded_purchase !== null
            ? en
                ? 'Recorded cost'
                : '已录采购价'
            : en
              ? 'Not set'
              : '未填写采购价';
    if (row.is_whole_model) return en ? 'No model override' : '未设置整模型单价';
    return en ? 'Live price' : '当前售价';
}

function canRepairRetail(row: ClassifiedPriceRow, group: ClassifiedGroup) {
    if (!row.can_edit_retail || row.retail_source !== 'manual') return false;
    if (row.is_whole_model)
        return group.rows.some(
            (condition) =>
                condition.model === row.model && condition.retail_drift && condition.retail_source === 'model',
        );
    return row.retail_drift === true && row.intended_retail !== undefined;
}

function canRepairMarkup(group: ClassifiedGroup) {
    return (
        group.can_edit_markup &&
        group.markup_percent !== null &&
        group.rows.some((row) => row.retail_drift && row.retail_source === 'markup')
    );
}

function matchesSearch(group: ClassifiedGroup, row: ClassifiedPriceRow, query: string) {
    return (
        !query ||
        [group.display_name, row.model, row.display_name, row.label].some((text) => text?.toLowerCase().includes(query))
    );
}

function groupModelTypes(group: ClassifiedGroup): Set<PlazaModelTypeFilter> {
    const models = new Set([
        ...(group.models ?? []).map((model) => model.model),
        ...group.rows.map((row) => row.model),
    ]);
    return new Set([...models].map((model) => plazaModelTypeFilterForType(categorizeByType(model))));
}

function modelTypeLabel(type: PlazaModelTypeFilter, en: boolean) {
    const labels: Record<PlazaModelTypeFilter, [string, string]> = {
        video: ['Video', '视频'],
        image: ['Image', '图片'],
        text: ['Text', '文本'],
        audio: ['Audio', '音频'],
        embedding: ['Embedding', '嵌入'],
    };
    return labels[type][en ? 0 : 1];
}

export default function ClassifiedPricing({ isDark, en, initialCategory }: Props) {
    const [view, setView] = useState<View | null>(null);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState<string | null>(null);
    const [loadError, setLoadError] = useState('');
    const [saveFeedback, setSaveFeedback] = useState<SaveFeedback | null>(null);
    const [category, setCategory] = useState<Filter>(initialCategory ?? 'all');
    const [groupFilter, setGroupFilter] = useState('all');
    const [modelType, setModelType] = useState<PlazaModelTypeFilter | ''>('');
    const [search, setSearch] = useState('');
    const [expanded, setExpanded] = useState<Record<string, boolean>>({});
    const [drafts, setDrafts] = useState<Drafts>({});
    const [groupDrafts, setGroupDrafts] = useState<GroupDrafts>({});

    const groups = view?.groups ?? [];
    const busy = loading || saving !== null;
    const muted = isDark ? 'text-slate-400' : 'text-slate-500';
    const line = isDark ? 'border-slate-700' : 'border-portal-line';
    const panel = isDark ? 'bg-slate-800/70 text-slate-100' : 'bg-white text-portal-ink';
    const control = `min-h-11 rounded-lg border px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 disabled:cursor-not-allowed disabled:opacity-50 ${line} ${isDark ? 'bg-slate-900 text-slate-100' : 'bg-portal-canvas text-portal-ink'}`;
    const inputClass = `${control} w-28 text-right font-mono tabular-nums`;
    const button = `${control} inline-flex items-center justify-center gap-2 font-medium`;
    const saveButton =
        'min-h-11 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200';

    const refresh = useCallback(
        async (signal?: AbortSignal) => {
            setLoading(true);
            setLoadError('');
            setSaveFeedback(null);
            try {
                const response = await fetch(endpoint, { cache: 'no-store', signal });
                const data = await response.json().catch(() => null);
                if (!response.ok || !Array.isArray(data?.groups))
                    throw new Error(data?.message || (en ? 'Unable to load pricing.' : '读取定价失败。'));
                setView(data);
            } catch (caught) {
                if (!signal?.aborted)
                    setLoadError(
                        caught instanceof Error ? caught.message : en ? 'Unable to load pricing.' : '读取定价失败。',
                    );
            } finally {
                if (!signal?.aborted) setLoading(false);
            }
        },
        [en],
    );

    useEffect(() => {
        const controller = new AbortController();
        // eslint-disable-next-line react-hooks/set-state-in-effect -- initial request
        void refresh(controller.signal);
        return () => controller.abort();
    }, [refresh]);

    const query = search.trim().toLowerCase();
    const eligibleGroups = groups.filter(
        (group) =>
            !(
                category === 'all' &&
                group.category === 'component_token' &&
                group.models?.length &&
                group.models.every((model) => model.can_convert_image)
            ) &&
            (category === 'all' || group.category === category),
    );
    const groupTypes = new Map(eligibleGroups.map((group) => [group.id, groupModelTypes(group)]));
    const modelTypeCounts = Object.fromEntries(
        PLAZA_MODEL_TYPE_FILTERS.map((type) => [
            type,
            eligibleGroups.filter((group) => groupTypes.get(group.id)?.has(type)).length,
        ]),
    ) as Record<PlazaModelTypeFilter, number>;
    const modelTypeTotal = eligibleGroups.filter((group) => groupModelTypes(group).size > 0).length;
    const visibleGroups = groups.filter(
        (group) =>
            !(
                category === 'all' &&
                group.category === 'component_token' &&
                group.models?.length &&
                group.models.every((model) => model.can_convert_image)
            ) &&
            (category === 'all' || group.category === category) &&
            (!modelType || groupTypes.get(group.id)?.has(modelType)) &&
            (groupFilter === 'all' || group.key === groupFilter) &&
            (!query ||
                group.display_name.toLowerCase().includes(query) ||
                group.rows.some((row) => matchesSearch(group, row, query)) ||
                (group.models ?? []).some((model) =>
                    [model.model, model.display_name].some((name) => name.toLowerCase().includes(query)),
                )),
    );
    const distinctGroups = [
        ...new Map(
            groups.filter((g) => category === 'all' || g.category === category).map((g) => [g.key, g.display_name]),
        ).entries(),
    ];
    const visibleCategories = PRICING_CATEGORIES.filter(
        (key) => key !== 'component_token' || groups.some((group) => group.category === key),
    );
    const editRow = (row: ClassifiedPriceRow, field: 'purchase' | 'retail', value: string) => {
        setDrafts((current) => ({ ...current, [row.id]: { ...current[row.id], [field]: value } }));
        setSaveFeedback(null);
    };

    function toggleImage(group: ClassifiedGroup, whole: ClassifiedPriceRow, checked: boolean) {
        setDrafts((current) => {
            if (checked) return { ...current, [whole.id]: { convert_to_image: true } };
            const next = { ...current };
            for (const row of group.rows) if (row.model === whole.model) delete next[row.id];
            return next;
        });
        if (
            !checked &&
            group.rows.every(
                (row) => row.pending_image_conversion && (row.id === whole.id || !drafts[row.id]?.convert_to_image),
            )
        ) {
            setGroupDrafts((current) => ({ ...current, [group.id]: {} }));
        }
        setSaveFeedback(null);
    }

    const editGroupRate = (group: ClassifiedGroup, field: keyof GroupDraft, value: string) => {
        setGroupDrafts((current) => ({ ...current, [group.id]: { ...current[group.id], [field]: value } }));
        setSaveFeedback(null);
    };

    function changes(group: ClassifiedGroup): ClassifiedRowEdit[] {
        return group.rows.flatMap((row) => {
            const draft = drafts[row.id];
            if (!draft) return [];
            const update: ClassifiedRowEdit = { id: row.id, expected_state: row.expected_state };
            if (draft.convert_to_image) update.convert_to_image = true;
            for (const field of ['purchase', 'retail'] as const) {
                if (draft[field] === undefined) continue;
                const source = field === 'purchase' ? row.purchase_source : row.retail_source;
                const text = draft[field].trim();
                if (!text) {
                    if (source === 'manual') update[field] = null;
                    continue;
                }
                const value = validPrice(text, row[field]);
                if (value === null)
                    throw new Error(
                        en
                            ? `Enter a positive price for ${row.display_name}.`
                            : `请填写 ${row.display_name} 的有效正数单价。`,
                    );
                if (source !== 'manual' || value !== row[field] || (field === 'retail' && canRepairRetail(row, group)))
                    update[field] = value;
            }
            return update.purchase === undefined && update.retail === undefined && !update.convert_to_image
                ? []
                : [update];
        });
    }

    function groupChanges(group: ClassifiedGroup): ClassifiedGroupEdit[] {
        const draft = groupDrafts[group.id] ?? {};
        const update: ClassifiedGroupEdit = {
            id: group.id,
            expected_state: group.expected_state,
            expected_purchase_rate: group.purchase_rate,
            expected_retail_rate: group.retail_rate,
        };
        if (draft.purchase_rate !== undefined && draft.purchase_rate !== pricingNumberInput(group.purchase_rate)) {
            if (!draft.purchase_rate.trim()) update.purchase_rate = null;
            else {
                const value = validPrice(draft.purchase_rate, group.purchase_rate, 1000);
                if (value === null) throw new Error(en ? 'Enter a positive buy rate.' : '请填写有效进货率。');
                update.purchase_rate = value;
            }
        }
        if (draft.retail_rate !== undefined && draft.retail_rate !== pricingNumberInput(group.retail_rate)) {
            const value = validPrice(draft.retail_rate, group.retail_rate, 1000);
            if (value === null) throw new Error(en ? 'Enter a positive sell rate.' : '请填写有效售价率。');
            update.retail_rate = value;
        }
        if (
            draft.markup_percent !== undefined &&
            (draft.markup_percent !== pricingNumberInput(group.markup_percent) || canRepairMarkup(group))
        ) {
            const value = markupPercent(group, draft);
            if (draft.markup_percent.trim() && value === null)
                throw new Error(en ? 'Enter a markup from 0 to 1000%.' : '请输入 0 至 1000 的加价百分比。');
            update.markup_percent = value;
        }
        return update.purchase_rate === undefined &&
            update.retail_rate === undefined &&
            update.markup_percent === undefined
            ? []
            : [update];
    }

    function hasChanges(group: ClassifiedGroup): boolean {
        const draft = groupDrafts[group.id];
        if (
            draft &&
            (['purchase_rate', 'retail_rate', 'markup_percent'] as const).some(
                (field) =>
                    draft[field] !== undefined &&
                    (draft[field] !== pricingNumberInput(group[field]) ||
                        (field === 'markup_percent' && canRepairMarkup(group))),
            )
        )
            return true;
        return group.rows.some((row) => {
            const values = drafts[row.id];
            if (values?.convert_to_image) return true;
            return (
                values &&
                (['purchase', 'retail'] as const).some((field) => {
                    if (values[field] === undefined) return false;
                    const source = field === 'purchase' ? row.purchase_source : row.retail_source;
                    return source === 'manual'
                        ? values[field] !== pricingNumberInput(row[field]) ||
                              (field === 'retail' && canRepairRetail(row, group))
                        : values[field].trim() !== '';
                })
            );
        });
    }

    function clearDraft(group: ClassifiedGroup, keep = new Set<string>()) {
        setDrafts((current) => {
            const next = { ...current };
            for (const row of group.rows) if (!keep.has(row.id)) delete next[row.id];
            return next;
        });
        setGroupDrafts((current) => {
            if (keep.has(group.id)) return current;
            const next = { ...current };
            delete next[group.id];
            return next;
        });
    }

    async function save(group: ClassifiedGroup) {
        if (busy) return;
        setSaving(group.id);
        setSaveFeedback(null);
        try {
            const grouped = group.category === 'text' || group.category === 'component_token';
            const groupEdits = groupChanges(group);
            const rowEdits = grouped ? [] : changes(group);
            if (!groupEdits.length && !rowEdits.length) {
                clearDraft(group);
                return;
            }
            const response = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ...(groupEdits.length && { groups: groupEdits }),
                    ...(rowEdits.length && { edits: rowEdits }),
                }),
            });
            const result = await response.json().catch(() => null);
            if (Array.isArray(result?.groups)) {
                // Preserve the original versions for edits still pending in other groups.
                setView({
                    groups: result.groups.map(
                        (incoming: ClassifiedGroup) =>
                            groups.find(
                                (saved) => saved.id === incoming.id && saved.id !== group.id && hasChanges(saved),
                            ) ?? incoming,
                    ),
                });
            }
            if (result?.errors?.length && Array.isArray(result.groups)) {
                const errors: { id: string; message: string }[] = result.errors;
                clearDraft(group, new Set(errors.map(({ id }) => id)));
                throw new Error(errors.map(({ message }) => message).join('\n'));
            }
            if (!response.ok || !Array.isArray(result?.groups))
                throw new Error(result?.message || (en ? 'Unable to save prices.' : '保存价格失败。'));
            clearDraft(group);
            setSaveFeedback({
                groupId: group.id,
                kind: 'success',
                message: en ? `Prices saved for ${group.display_name}.` : `${group.display_name} 定价已保存。`,
            });
        } catch (caught) {
            setSaveFeedback({
                groupId: group.id,
                kind: 'error',
                message: caught instanceof Error ? caught.message : en ? 'Unable to save prices.' : '保存价格失败。',
            });
        } finally {
            setSaving(null);
        }
    }

    function rateInputs(group: ClassifiedGroup) {
        const draft = groupDrafts[group.id];
        const purchase = groupRateValue(group, draft, 'purchase_rate');
        const retail = groupRateValue(group, draft, 'retail_rate');
        return (
            <div className="flex flex-wrap items-end gap-x-5 gap-y-3">
                <label className="flex flex-col gap-1 text-sm">
                    {en ? 'Purchase rate' : '进货率'}
                    <input
                        aria-label={`${group.display_name} ${en ? 'Purchase rate' : '进货率'}`}
                        type="number"
                        step="any"
                        min="0"
                        className={inputClass}
                        disabled={busy || group.can_edit_purchase_rate === false}
                        value={draft?.purchase_rate ?? pricingNumberInput(group.purchase_rate)}
                        placeholder={en ? 'Not set' : '未填'}
                        onChange={(event) => editGroupRate(group, 'purchase_rate', event.target.value)}
                    />
                </label>
                <label className="flex flex-col gap-1 text-sm">
                    {en ? 'Sell rate' : '售价率'}
                    <input
                        aria-label={`${group.display_name} ${en ? 'Sell rate' : '售价率'}`}
                        type="number"
                        step="any"
                        min="0"
                        className={inputClass}
                        disabled={busy || group.sale_rules_managed}
                        value={draft?.retail_rate ?? pricingNumberInput(group.retail_rate)}
                        placeholder="—"
                        onChange={(event) => editGroupRate(group, 'retail_rate', event.target.value)}
                    />
                </label>
                <div className="flex flex-col gap-1 text-sm">
                    <span className={muted}>{en ? 'Gross margin' : '毛利率'}</span>
                    <span className="min-h-11 py-3 font-mono tabular-nums">{margin(purchase, retail)}</span>
                </div>
                {group.sale_rules_managed && (
                    <span className={`pb-3 text-xs ${muted}`}>
                        {en ? 'Sell rate managed by sale rules.' : '售价率由售卖规则管理。'}
                    </span>
                )}
            </div>
        );
    }

    return (
        <section
            aria-label={en ? 'Classified platform pricing' : '按计费方式统一定价'}
            aria-busy={busy}
            className="space-y-4"
        >
            {(modelTypeTotal > 0 || modelType) && (
                <section
                    aria-label={en ? 'Model category' : '模型类型'}
                    className={`mb-3 rounded-xl border px-4 py-3 ${
                        isDark ? 'border-slate-700 bg-slate-800/50' : 'border-slate-200 bg-white'
                    }`}
                >
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
                        <span
                            className={`shrink-0 pt-2 text-sm font-medium sm:w-28 ${
                                isDark ? 'text-slate-300' : 'text-slate-600'
                            }`}
                        >
                            {en ? 'Model category' : '模型类型'}
                        </span>
                        <div
                            className="flex flex-1 flex-wrap gap-2"
                            role="group"
                            aria-label={en ? 'Model category' : '模型类型'}
                        >
                            <button
                                type="button"
                                aria-label={en ? 'All model types' : '全部模型类型'}
                                aria-pressed={!modelType}
                                onClick={() => setModelType('')}
                                className={[
                                    'inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-full border px-3 text-sm transition-colors',
                                    !modelType
                                        ? isDark
                                            ? 'border-emerald-500 bg-emerald-500 text-white'
                                            : 'border-slate-900 bg-slate-900 text-white'
                                        : isDark
                                          ? 'border-slate-600 bg-slate-800 text-slate-200 hover:border-slate-400'
                                          : 'border-slate-200 bg-white text-slate-700 hover:border-slate-400',
                                ].join(' ')}
                            >
                                <span>{en ? 'All model types' : '全部模型类型'}</span>
                                <span
                                    className={
                                        !modelType ? 'text-white/70' : isDark ? 'text-slate-400' : 'text-slate-500'
                                    }
                                >
                                    {modelTypeTotal}
                                </span>
                            </button>
                            {PLAZA_MODEL_TYPE_FILTERS.filter(
                                (type) => modelTypeCounts[type] > 0 || modelType === type,
                            ).map((type) => {
                                const selected = modelType === type;
                                return (
                                    <button
                                        key={type}
                                        type="button"
                                        aria-label={modelTypeLabel(type, en)}
                                        aria-pressed={selected}
                                        onClick={() => setModelType(type)}
                                        className={[
                                            'inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-full border px-3 text-sm transition-colors',
                                            selected
                                                ? isDark
                                                    ? 'border-emerald-500 bg-emerald-500 text-white'
                                                    : 'border-slate-900 bg-slate-900 text-white'
                                                : isDark
                                                  ? 'border-slate-600 bg-slate-800 text-slate-200 hover:border-slate-400'
                                                  : 'border-slate-200 bg-white text-slate-700 hover:border-slate-400',
                                        ].join(' ')}
                                    >
                                        <span>{modelTypeLabel(type, en)}</span>
                                        <span
                                            className={
                                                selected
                                                    ? 'text-white/70'
                                                    : isDark
                                                      ? 'text-slate-400'
                                                      : 'text-slate-500'
                                            }
                                        >
                                            {modelTypeCounts[type]}
                                        </span>
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                </section>
            )}
            <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center flex-wrap gap-2">
                    <label className="sr-only" htmlFor="platform-pricing-category">
                        {en ? 'Billing category' : '计费分类'}
                    </label>
                    <select
                        id="platform-pricing-category"
                        className={control}
                        value={category}
                        disabled={busy}
                        onChange={(event) => {
                            setCategory(event.target.value as Filter);
                            setGroupFilter('all');
                        }}
                    >
                        <option value="all">{en ? 'All billing types' : '全部计费类型'}</option>
                        {visibleCategories.map((key) => (
                            <option key={key} value={key}>
                                {pricingCategoryLabel(key, en)}
                            </option>
                        ))}
                    </select>
                    <label className="sr-only" htmlFor="platform-pricing-group">
                        {en ? 'Group' : '分组'}
                    </label>
                    <select
                        id="platform-pricing-group"
                        className={control}
                        value={groupFilter}
                        disabled={busy}
                        onChange={(event) => setGroupFilter(event.target.value)}
                    >
                        <option value="all">{en ? 'All groups' : '全部分组'}</option>
                        {distinctGroups.map(([key, name]) => (
                            <option key={key} value={key}>
                                {name}
                            </option>
                        ))}
                    </select>
                    <label className={`relative flex items-center ${control}`}>
                        <Search className="h-4 w-4 shrink-0 opacity-60" aria-hidden="true" />
                        <span className="sr-only">{en ? 'Search models' : '搜索模型'}</span>
                        <input
                            className="w-40 bg-transparent pl-2 outline-none sm:w-48"
                            value={search}
                            placeholder={en ? 'Search models' : '搜索模型'}
                            onChange={(event) => setSearch(event.target.value)}
                        />
                    </label>
                </div>
                <button
                    className={button}
                    type="button"
                    disabled={busy || groups.some(hasChanges)}
                    onClick={() => void refresh()}
                >
                    <RefreshCw className="size-4" aria-hidden="true" />
                    {en ? 'Refresh' : '刷新'}
                </button>
            </div>
            {groups.some(hasChanges) && (
                <p className={`text-xs ${muted}`}>
                    {en
                        ? 'Unsaved changes. Group saves apply to the entire billing group, including rows hidden by search.'
                        : '有未保存的修改。分组操作应用于整个计费分组，包括搜索结果中隐藏的模型。'}
                </p>
            )}
            {loadError && (
                <p role="alert" className="whitespace-pre-wrap text-sm text-red-600 dark:text-red-300">
                    {loadError}
                </p>
            )}
            {loading && !view && (
                <p role="status" className={`py-8 text-center text-sm ${muted}`}>
                    {en ? 'Loading prices…' : '正在读取定价…'}
                </p>
            )}
            {view && visibleGroups.length === 0 && (
                <p className={`py-8 text-center text-sm ${muted}`}>
                    {en ? 'No matching models.' : '没有匹配的定价分组。'}
                </p>
            )}
            {visibleGroups.map((group) => {
                const key = group.id;
                const grouped = group.category === 'text' || group.category === 'component_token';
                const open = expanded[key] ?? (category !== 'all' || query.length > 0 || groupFilter !== 'all');
                const candidates = group.rows.filter((row) => row.pending_image_conversion && row.is_whole_model);
                const converting = new Set(
                    candidates.filter((row) => drafts[row.id]?.convert_to_image).map((row) => row.model),
                );
                const activeRows = group.rows.filter(
                    (row) => !row.pending_image_conversion || converting.has(row.model),
                );
                const rows = activeRows.filter((row) => matchesSearch(group, row, query));
                const unit = group.rows[0]?.unit;
                const groupDraft = groupDrafts[group.id];
                const markup = markupPercent(group, groupDraft);
                const conditions = activeRows.filter((row) => !row.is_whole_model);
                const purchase = conditions.map((row) => purchaseValue(row, drafts[row.id]));
                const retail = conditions.map(
                    (row) => retailPricing(row, group, drafts, markup, groupDraft?.markup_percent !== undefined).amount,
                );
                return (
                    <div key={key} className={`rounded-xl border ${line} ${panel} shadow-sm`}>
                        <div className="flex flex-wrap items-center justify-between gap-3 p-4">
                            <button
                                type="button"
                                aria-expanded={open}
                                className="inline-flex items-center gap-2 text-left font-semibold focus-visible:outline-2 focus-visible:outline-indigo-500"
                                onClick={() => setExpanded((current) => ({ ...current, [key]: !open }))}
                            >
                                {open ? (
                                    <ChevronDown className="size-4" aria-hidden="true" />
                                ) : (
                                    <ChevronRight className="size-4" aria-hidden="true" />
                                )}
                                <span>
                                    <span className="block">{group.display_name}</span>
                                    <span className={`block text-xs font-normal ${muted}`}>
                                        {candidates.length && !activeRows.length
                                            ? en
                                                ? 'Images · currently billed by token'
                                                : '图片模型 · 当前按 Token'
                                            : pricingCategoryLabel(group.category, en)}{' '}
                                        ·{' '}
                                        {grouped
                                            ? (group.models?.length ?? 0)
                                            : new Set(group.rows.map((row) => row.model)).size}{' '}
                                        {en ? 'models' : '个模型'}
                                    </span>
                                </span>
                            </button>
                            {grouped ? (
                                rateInputs(group)
                            ) : (
                                <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
                                    <div>
                                        <span className={`block text-xs ${muted}`}>
                                            {en ? 'Purchase price' : '采购价'}
                                        </span>
                                        <span className="font-mono">
                                            {priceRange(purchase)}{' '}
                                            {unit
                                                ? localizedUnit(unit, en).replace(/^¥\//, '/').replace(/^元\//, '/')
                                                : ''}
                                        </span>
                                    </div>
                                    <label className="flex flex-col gap-1">
                                        <span>{en ? 'Purchase markup (%)' : '采购加价 (%)'}</span>
                                        <input
                                            aria-label={`${group.display_name} ${en ? 'Purchase markup' : '采购加价'}`}
                                            type="number"
                                            min="0"
                                            max="1000"
                                            step="any"
                                            className={inputClass}
                                            disabled={busy || !group.can_edit_markup || !activeRows.length}
                                            value={
                                                groupDraft?.markup_percent ?? pricingNumberInput(group.markup_percent)
                                            }
                                            placeholder="—"
                                            onChange={(event) =>
                                                editGroupRate(group, 'markup_percent', event.target.value)
                                            }
                                        />
                                        {canRepairMarkup(group) && (
                                            <button
                                                type="button"
                                                disabled={busy}
                                                className={`text-left text-xs underline ${muted}`}
                                                onClick={() =>
                                                    editGroupRate(
                                                        group,
                                                        'markup_percent',
                                                        pricingNumberInput(group.markup_percent),
                                                    )
                                                }
                                            >
                                                {en ? 'Restore saved markup' : '恢复已保存分组加价'}
                                            </button>
                                        )}
                                        {group.markup_percent !== null && (
                                            <span className={`text-xs ${muted}`}>
                                                {en ? 'Clear to keep live prices' : '清空保留当前售价'}
                                                {!group.can_edit_markup && groupDraft?.markup_percent !== '' && (
                                                    <button
                                                        type="button"
                                                        disabled={busy}
                                                        className="ml-2 underline"
                                                        onClick={() => editGroupRate(group, 'markup_percent', '')}
                                                    >
                                                        {en ? 'Clear' : '清空'}
                                                    </button>
                                                )}
                                            </span>
                                        )}
                                    </label>
                                    <div>
                                        <span className={`block text-xs ${muted}`}>
                                            {en ? 'Retail price' : '主站售价'}
                                        </span>
                                        <span className="font-mono">
                                            {priceRange(retail)}{' '}
                                            {unit
                                                ? localizedUnit(unit, en).replace(/^¥\//, '/').replace(/^元\//, '/')
                                                : ''}
                                        </span>
                                    </div>
                                </div>
                            )}
                            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                                {saveFeedback?.groupId === key && (
                                    <p
                                        role={saveFeedback.kind === 'success' ? 'status' : 'alert'}
                                        className={`min-w-0 max-w-xs whitespace-pre-wrap break-words text-sm ${saveFeedback.kind === 'success' ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-300'}`}
                                    >
                                        {saveFeedback.message}
                                    </p>
                                )}
                                <div className="flex items-center gap-2">
                                    {hasChanges(group) && (
                                        <button
                                            type="button"
                                            className={button}
                                            disabled={busy}
                                            onClick={() => {
                                                clearDraft(group);
                                                if (saveFeedback?.groupId === key) setSaveFeedback(null);
                                            }}
                                        >
                                            {en ? 'Discard' : '取消修改'}
                                        </button>
                                    )}
                                    <button
                                        type="button"
                                        className={saveButton}
                                        disabled={busy || !hasChanges(group)}
                                        aria-label={`${en ? 'Save' : '保存'} ${group.display_name}`}
                                        onClick={() => save(group)}
                                    >
                                        {saving === key
                                            ? en
                                                ? 'Saving…'
                                                : '保存中…'
                                            : converting.size
                                              ? en
                                                  ? `Save and switch ${converting.size} to per-request billing`
                                                  : `保存并切换 ${converting.size} 个模型为按次计费`
                                              : en
                                                ? 'Save'
                                                : '保存'}
                                    </button>
                                </div>
                            </div>
                        </div>
                        {open && candidates.length > 0 && (
                            <div className={`border-t px-4 py-3 text-sm ${line}`}>
                                <fieldset>
                                    <legend className="font-medium">
                                        {en
                                            ? 'Switch from token to per-request billing on save'
                                            : '当前按 Token 计费，勾选的模型保存后改为按次计费'}
                                    </legend>
                                    <div className="flex flex-wrap gap-x-6">
                                        {candidates
                                            .filter(
                                                (row) => matchesSearch(group, row, query) || converting.has(row.model),
                                            )
                                            .map((row) => (
                                                <label
                                                    key={row.id}
                                                    className="flex min-h-11 cursor-pointer items-center gap-2 break-all"
                                                >
                                                    <input
                                                        type="checkbox"
                                                        className="size-4"
                                                        disabled={busy}
                                                        checked={converting.has(row.model)}
                                                        aria-label={`${row.display_name} ${en ? 'Bill per request' : '按次计费'}`}
                                                        onChange={(event) =>
                                                            toggleImage(group, row, event.target.checked)
                                                        }
                                                    />
                                                    {row.display_name}
                                                </label>
                                            ))}
                                    </div>
                                </fieldset>
                            </div>
                        )}
                        {open && grouped && !group.rows.length && (
                            <ul className={`grid gap-x-8 gap-y-3 border-t p-4 sm:grid-cols-2 xl:grid-cols-3 ${line}`}>
                                {(group.models ?? [])
                                    .filter(
                                        (model) =>
                                            !query ||
                                            group.display_name.toLowerCase().includes(query) ||
                                            model.model.toLowerCase().includes(query) ||
                                            model.display_name.toLowerCase().includes(query),
                                    )
                                    .map((model) => (
                                        <li key={model.model} className="text-sm">
                                            <span>{model.display_name}</span>
                                            <code className={`block break-all text-xs ${muted}`}>{model.model}</code>
                                        </li>
                                    ))}
                            </ul>
                        )}
                        {open && rows.length > 0 && (
                            <div className={`overflow-x-auto border-t ${line}`}>
                                <table className="w-full min-w-[680px] text-left text-sm">
                                    <caption className="sr-only">{group.display_name}</caption>
                                    <thead className={`border-b ${line} ${muted}`}>
                                        <tr>
                                            <th className="px-4 py-3 font-medium">{en ? 'Model' : '模型'}</th>
                                            <th className="px-3 py-3 font-medium">
                                                {en ? 'Billing unit / condition' : '计费条件及单位'}
                                            </th>
                                            <th className="px-3 py-3 font-medium">
                                                {en ? 'Purchase price' : '采购价'}
                                            </th>
                                            <th className="px-3 py-3 font-medium">
                                                {en ? 'Retail price' : '主站售价'}
                                            </th>
                                            <th className="px-3 py-3 font-medium">{en ? 'Gross margin' : '毛利率'}</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {rows.map((row) => {
                                            const draft = drafts[row.id];
                                            const purchase = purchaseValue(row, draft);
                                            const {
                                                amount: retail,
                                                inherited,
                                                preview,
                                            } = retailPricing(
                                                row,
                                                group,
                                                drafts,
                                                markup,
                                                groupDraft?.markup_percent !== undefined,
                                            );
                                            const label = [
                                                row.display_name,
                                                row.label || (en ? 'Model' : '整模型'),
                                            ].join(' ');
                                            return (
                                                <tr key={row.id} className={`border-b last:border-0 ${line}`}>
                                                    <th scope="row" className="px-4 py-3 font-medium">
                                                        {row.display_name}
                                                        <code
                                                            className={`block text-xs font-normal break-all ${muted}`}
                                                        >
                                                            {row.model}
                                                        </code>
                                                        {row.reason && (
                                                            <span className={`mt-1 block text-xs font-normal ${muted}`}>
                                                                {row.reason}
                                                            </span>
                                                        )}
                                                    </th>
                                                    <td className="px-3 py-3">
                                                        <span className="block">
                                                            {row.label || (en ? 'Model' : '整模型')}
                                                        </span>
                                                        <span className={`text-xs ${muted}`}>
                                                            {localizedUnit(row.unit, en)}
                                                        </span>
                                                    </td>
                                                    {(['purchase', 'retail'] as const).map((field) => {
                                                        const isPurchase = field === 'purchase';
                                                        const allowed =
                                                            !grouped &&
                                                            (isPurchase ? row.can_edit_purchase : row.can_edit_retail);
                                                        const name = isPurchase
                                                            ? en
                                                                ? 'Purchase price'
                                                                : '采购价'
                                                            : en
                                                              ? 'Retail price'
                                                              : '主站售价';
                                                        const source = isPurchase
                                                            ? row.purchase_source
                                                            : row.retail_source;
                                                        const amount = isPurchase ? purchase : retail;
                                                        const manuallySet = source === 'manual';
                                                        const canClear =
                                                            draft?.[field] === undefined
                                                                ? manuallySet
                                                                : !!draft[field]?.trim();
                                                        const restoreLabel = isPurchase
                                                            ? en
                                                                ? 'Clear'
                                                                : '清空继承'
                                                            : wholeModelPrice(row, group, drafts).amount !== null
                                                              ? en
                                                                  ? 'Use model price'
                                                                  : '恢复跟随整模型'
                                                              : en
                                                                ? 'Use group pricing'
                                                                : '恢复跟随分组';
                                                        return (
                                                            <td key={field} className="px-3 py-3 align-top">
                                                                {allowed ? (
                                                                    <input
                                                                        type="number"
                                                                        min="0"
                                                                        step="any"
                                                                        className={inputClass}
                                                                        disabled={busy}
                                                                        aria-label={`${label} ${name} (${localizedUnit(row.unit, en)})`}
                                                                        value={
                                                                            draft?.[field] ??
                                                                            (manuallySet
                                                                                ? pricingNumberInput(row[field])
                                                                                : '')
                                                                        }
                                                                        placeholder={pricingNumberInput(amount) || '—'}
                                                                        onChange={(event) =>
                                                                            editRow(row, field, event.target.value)
                                                                        }
                                                                    />
                                                                ) : (
                                                                    <span className="font-mono">
                                                                        {row.is_whole_model && field === 'purchase'
                                                                            ? '—'
                                                                            : money(row[field])}
                                                                    </span>
                                                                )}
                                                                {allowed && (
                                                                    <p className={`mt-1 text-xs ${muted}`}>
                                                                        {sourceLabel(
                                                                            row,
                                                                            field,
                                                                            draft,
                                                                            inherited,
                                                                            preview,
                                                                            en,
                                                                        )}
                                                                        {field === 'retail' &&
                                                                            canRepairRetail(row, group) && (
                                                                                <button
                                                                                    type="button"
                                                                                    className="ml-2 underline"
                                                                                    disabled={busy}
                                                                                    onClick={() =>
                                                                                        editRow(
                                                                                            row,
                                                                                            'retail',
                                                                                            pricingNumberInput(
                                                                                                row.is_whole_model
                                                                                                    ? row.retail
                                                                                                    : row.intended_retail,
                                                                                            ),
                                                                                        )
                                                                                    }
                                                                                >
                                                                                    {en
                                                                                        ? 'Restore saved price'
                                                                                        : '恢复已保存单价'}
                                                                                </button>
                                                                            )}
                                                                        {canClear && (
                                                                            <button
                                                                                type="button"
                                                                                aria-label={`${restoreLabel} ${label} ${name}`}
                                                                                className="ml-2 inline-flex min-h-9 items-center gap-1 whitespace-nowrap underline underline-offset-2 hover:text-indigo-600 focus-visible:outline-2 disabled:opacity-50 dark:hover:text-indigo-300"
                                                                                disabled={busy}
                                                                                onClick={() => editRow(row, field, '')}
                                                                            >
                                                                                <RotateCcw
                                                                                    className="size-3.5"
                                                                                    aria-hidden="true"
                                                                                />
                                                                                {restoreLabel}
                                                                            </button>
                                                                        )}
                                                                    </p>
                                                                )}
                                                            </td>
                                                        );
                                                    })}
                                                    <td className="px-3 py-3 font-mono tabular-nums">
                                                        {margin(purchase, retail)}
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>
                );
            })}
        </section>
    );
}
