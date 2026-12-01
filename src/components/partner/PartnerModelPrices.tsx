'use client';

import { useEffect, useMemo, useState } from 'react';
import { Save, Search } from 'lucide-react';
import type { PartnerModelPricingRow } from '@/lib/partner/model-pricing-types';

type Side = 'wholesale' | 'retail';
type EditableRatio = 'wholesale_ratio' | 'retail_ratio' | 'owner_ratio';

function cellId(group: string, model: string, condition: string): string {
    return JSON.stringify([group, model, condition]);
}

function draftRatio(draft: string | undefined, saved: number | null): number | null {
    if (draft === undefined) return saved;
    return draft.trim() === '' ? null : Number(draft);
}

const formatCny = new Intl.NumberFormat('en', { maximumFractionDigits: 6 });

function priceUnit(unit: PartnerModelPricingRow['base_prices'][number]['unit'], en: boolean): string {
    if (unit === 'call') return en ? 'request' : '次';
    if (unit === 'second') return en ? 'second' : '秒';
    return en ? '1M tokens' : '百万 token';
}

function inputValue(ratio: number | null, secondBase: number | null): string {
    if (ratio === null) return '';
    return secondBase === null ? String(ratio) : String(Number((ratio * secondBase).toFixed(12)));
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
    const tokenUnit = en ? '1M tokens' : '百万 token';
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
}: {
    endpoint: string;
    side: Side;
    locale?: string;
    dark?: boolean;
}) {
    const en = locale === 'en';
    const adminEdit = side === 'wholesale';
    const [rows, setRows] = useState<PartnerModelPricingRow[]>([]);
    const [drafts, setDrafts] = useState<Record<string, string>>({});
    const [ownerDrafts, setOwnerDrafts] = useState<Record<string, string>>({});
    const [group, setGroup] = useState('');
    const [search, setSearch] = useState('');
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const [saved, setSaved] = useState(false);
    const field = side === 'retail' ? 'retail_ratio' : 'wholesale_ratio';
    const failure = en ? 'Unable to load prices.' : '价格加载失败。';
    const inputClass = `rounded-lg border px-3 py-2 text-sm ${dark ? 'border-slate-600 bg-slate-700 text-white' : 'border-portal-line bg-portal-canvas text-portal-ink'}`;
    useEffect(() => {
        const controller = new AbortController();
        fetch(endpoint, { signal: controller.signal })
            .then(async (response) => {
                const data = await response.json();
                if (!response.ok) throw new Error(data.message || failure);
                setRows(data.prices);
            })
            .catch((reason: unknown) => {
                if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : failure);
            })
            .finally(() => {
                if (!controller.signal.aborted) setLoading(false);
            });
        return () => controller.abort();
    }, [endpoint, failure]);

    const groups = useMemo(() => new Map(rows.map((row) => [row.group_key, row.group_name])), [rows]);
    const query = search.trim().toLowerCase();
    const visible = rows.filter(
        (row) =>
            (!group || row.group_key === group) && `${row.model} ${row.display_name}`.toLowerCase().includes(query),
    );
    const collectChanges = (edited: Record<string, string>, rateField: EditableRatio) =>
        rows.flatMap((row) =>
            row.cells.flatMap((cell) => {
                const id = cellId(row.group_key, row.model, cell.condition);
                if (edited[id] === undefined) return [];
                const secondBase = row.base_prices.find((price) => price.unit === 'second')?.amount ?? null;
                const saved = cell[rateField];
                const current = draftRatio(edited[id], null);
                const ratio = current === null || secondBase === null ? current : current / secondBase;
                if (ratio === saved || edited[id] === inputValue(saved, secondBase)) return [];
                const identity = { group_key: row.group_key, model: row.model, condition: cell.condition };
                return [
                    {
                        ratio,
                        payload:
                            secondBase === null
                                ? { ...identity, ratio }
                                : { ...identity, price_cny_per_second: current },
                    },
                ];
            }),
        );
    const changes = collectChanges(drafts, field);
    const ownerChanges = adminEdit ? collectChanges(ownerDrafts, 'owner_ratio') : [];
    const changeCount = changes.length + ownerChanges.length;
    const invalid = [...changes, ...ownerChanges].some(({ ratio }) => {
        if (ratio === null) return false;
        const rounded = Math.round(ratio * 1e6) / 1e6;
        return !Number.isFinite(rounded) || rounded <= 0 || rounded > 100;
    });

    async function save() {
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
                }),
            });
            const result = await response.json();
            if (!response.ok) throw new Error(result.message || (en ? 'Unable to save prices.' : '价格保存失败。'));
            setRows(result.prices);
            setDrafts({});
            setOwnerDrafts({});
            setSaved(true);
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : en ? 'Unable to save prices.' : '价格保存失败。');
        } finally {
            setSaving(false);
        }
    }

    const primaryLabel = adminEdit ? (en ? 'Wholesale price' : '批发价') : en ? 'Retail price' : '零售价';
    const ownerLabel = en ? 'Self-use price' : '自用价';
    const secondUnit = en ? 'CNY/s' : '元/秒';

    return (
        <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-2">
                    <select
                        aria-label={en ? 'Tier' : '档次'}
                        value={group}
                        onChange={(event) => setGroup(event.target.value)}
                        className={inputClass}
                    >
                        <option value="">{en ? 'All tiers' : '全部档次'}</option>
                        {[...groups].map(([key, label]) => (
                            <option key={key} value={key}>
                                {label}
                            </option>
                        ))}
                    </select>
                    <label className="relative">
                        <Search
                            size={15}
                            className="pointer-events-none absolute left-3 top-3 opacity-60"
                            aria-hidden
                        />
                        <input
                            type="search"
                            aria-label={en ? 'Search models' : '搜索模型'}
                            placeholder={en ? 'Search models' : '搜索模型'}
                            className={`${inputClass} w-52 pl-9`}
                            value={search}
                            onChange={(event) => setSearch(event.target.value)}
                        />
                    </label>
                </div>
                <button
                    type="button"
                    onClick={save}
                    disabled={!changeCount || changeCount > 100 || invalid || saving}
                    className="inline-flex items-center gap-2 rounded-lg bg-brand-accent px-3 py-2 text-sm text-white disabled:opacity-50"
                >
                    <Save size={15} aria-hidden />
                    {saving ? (en ? 'Saving…' : '保存中…') : en ? 'Save' : '保存'}
                    {changeCount ? ` (${changeCount})` : ''}
                </button>
            </div>
            {error && (
                <p role="alert" className="text-sm text-red-600 dark:text-red-400">
                    {error}
                </p>
            )}
            {saved && (
                <p role="status" className="text-sm text-emerald-600 dark:text-emerald-400">
                    {en ? 'Prices saved.' : '价格已保存。'}
                </p>
            )}
            {invalid && (
                <p role="alert" className="text-sm text-red-600">
                    {en
                        ? 'Enter a positive price up to 100 times the base price, or a multiplier in the same range.'
                        : '请输入大于 0 且不超过基准价 100 倍的单价，或大于 0 且不超过 100 的倍率。'}
                </p>
            )}
            {changeCount > 100 && (
                <p role="alert" className="text-sm text-red-600">
                    {en ? 'Save up to 100 changes at a time.' : '每次最多保存 100 项改动。'}
                </p>
            )}
            {adminEdit && (
                <p className="text-xs opacity-80">
                    {en
                        ? 'Self-use prices apply when the partner uses the model. Leave blank to inherit the model’s self-use price or the wholesale price.'
                        : '自用价用于代理本人调用。留空时沿用整模型自用价，未设置整模型自用价则沿用批发价。'}
                </p>
            )}
            {loading ? (
                <p role="status" className="text-sm">
                    {en ? 'Loading…' : '加载中…'}
                </p>
            ) : !visible.length ? (
                <p className="text-sm">{en ? 'No matching models.' : '没有匹配的模型。'}</p>
            ) : (
                <div className="overflow-x-auto rounded-lg border border-portal-line">
                    <table className="min-w-full text-sm">
                        <thead className="border-b border-portal-line text-left">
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
                                <th scope="col" className="p-3">
                                    {side === 'retail'
                                        ? en
                                            ? 'Wholesale price'
                                            : '批发价'
                                        : en
                                          ? 'Retail price'
                                          : '零售价'}
                                </th>
                                <th scope="col" className="p-3">
                                    {primaryLabel}
                                </th>
                                <th scope="col" className="p-3">
                                    {ownerLabel}
                                </th>
                            </tr>
                        </thead>
                        {visible.map((row) => {
                            const modelCell = row.cells[0];
                            const modelId = cellId(row.group_key, row.model, '');
                            const secondBase = row.base_prices.find((price) => price.unit === 'second')?.amount ?? null;
                            const modelRatio = draftRatio(drafts[modelId], modelCell[field]);
                            const modelOwnerRatio = draftRatio(ownerDrafts[modelId], modelCell.owner_ratio);
                            return (
                                <tbody
                                    key={cellId(row.group_key, row.model, '')}
                                    className="border-b border-portal-line last:border-0"
                                >
                                    {row.cells.map((cell, index) => {
                                        const id = cellId(row.group_key, row.model, cell.condition);
                                        const ratio = cell[field];
                                        const draft = drafts[id];
                                        const inherited = cell.condition ? modelRatio : null;
                                        const priceRatio =
                                            secondBase === null ? (draftRatio(draft, ratio) ?? inherited) : null;
                                        const ownerDraft = ownerDrafts[id];
                                        const ownerInherited = (cell.condition ? modelOwnerRatio : null) ?? priceRatio;
                                        const ownerPrice = adminEdit
                                            ? (draftRatio(ownerDraft, cell.owner_ratio) ?? ownerInherited)
                                            : cell.effective_owner_ratio;
                                        const accessibleLabel = `${row.display_name} ${row.group_name} ${cell.label}`;
                                        const opposite =
                                            side === 'retail'
                                                ? cell.effective_wholesale_ratio
                                                : cell.effective_retail_ratio;
                                        const allowed =
                                            side === 'wholesale' ||
                                            cell.effective_wholesale_ratio !== null ||
                                            (cell.condition === '' &&
                                                row.cells.some(
                                                    (variant) => variant.effective_wholesale_ratio !== null,
                                                ));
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
                                                        <span className="block text-xs opacity-70">
                                                            {row.group_name}
                                                        </span>
                                                    </th>
                                                )}
                                                <td className="p-3">
                                                    {cell.label}
                                                    {cell.route_ready === false && (
                                                        <span className="block text-xs text-amber-600 dark:text-amber-400">
                                                            {en ? 'Billing route pending' : '计费渠道待配置'}
                                                        </span>
                                                    )}
                                                </td>
                                                <td className="p-3 text-xs">
                                                    {cell.base_cny !== null ? (
                                                        `${en ? 'Official' : '官价'} ¥${cell.base_cny} / ${en ? '1M tokens' : '百万 token'}`
                                                    ) : row.basis === 'official_video_token' ? (
                                                        en ? (
                                                            'Official by condition'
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
                                                                    {base.label} ¥{base.amount} /{' '}
                                                                    {priceUnit(base.unit, en)}
                                                                </div>
                                                            ))}
                                                        </details>
                                                    )}
                                                </td>
                                                <td className="p-3">
                                                    {secondBase === null ? (
                                                        <>
                                                            <div className="font-mono">{opposite ?? '—'}</div>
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
                                                                ? '—'
                                                                : `${inputValue(opposite, secondBase)} ${secondUnit}`}
                                                        </div>
                                                    )}
                                                </td>
                                                <td className="p-2">
                                                    <input
                                                        type="number"
                                                        step="any"
                                                        min="0"
                                                        max={secondBase === null ? 100 : secondBase * 100}
                                                        aria-label={`${primaryLabel} ${accessibleLabel}${secondBase === null ? '' : ` (${secondUnit})`}`}
                                                        className={`${inputClass} w-28 text-right font-mono disabled:opacity-50`}
                                                        disabled={!allowed || saving}
                                                        value={draft ?? inputValue(ratio, secondBase)}
                                                        placeholder={inherited?.toString() ?? '—'}
                                                        onChange={(event) => {
                                                            setDrafts((current) => ({
                                                                ...current,
                                                                [id]: event.target.value,
                                                            }));
                                                            setSaved(false);
                                                        }}
                                                    />
                                                    {secondBase === null ? (
                                                        <PriceAmounts
                                                            row={row}
                                                            conditionBase={cell.base_cny}
                                                            ratio={priceRatio}
                                                            en={en}
                                                        />
                                                    ) : (
                                                        <span className="mt-1 block text-xs opacity-80">
                                                            {secondUnit}
                                                        </span>
                                                    )}
                                                </td>
                                                <td className="p-2">
                                                    {adminEdit ? (
                                                        <input
                                                            type="number"
                                                            step="any"
                                                            min="0"
                                                            max={secondBase === null ? 100 : secondBase * 100}
                                                            aria-label={`${ownerLabel} ${accessibleLabel}${secondBase === null ? '' : ` (${secondUnit})`}`}
                                                            className={`${inputClass} w-28 text-right font-mono disabled:opacity-50`}
                                                            disabled={saving}
                                                            value={
                                                                ownerDraft ?? inputValue(cell.owner_ratio, secondBase)
                                                            }
                                                            placeholder={
                                                                secondBase === null
                                                                    ? (ownerInherited?.toString() ?? '—')
                                                                    : (draft ?? inputValue(ratio, secondBase)) || '—'
                                                            }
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
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            );
                        })}
                    </table>
                </div>
            )}
        </section>
    );
}
