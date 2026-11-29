'use client';

import { useEffect, useMemo, useState } from 'react';
import { Save, Search } from 'lucide-react';
import type { PartnerModelPricingRow } from '@/lib/partner/model-pricing-types';

type Side = 'wholesale' | 'retail';

function cellId(group: string, model: string, condition: string): string {
    return JSON.stringify([group, model, condition]);
}

const formatCny = new Intl.NumberFormat('en', { maximumFractionDigits: 6 });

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
                    {price.label} ¥{formatCny.format(price.amount * ratio)} /{' '}
                    {price.unit === 'call' ? (en ? 'request' : '次') : tokenUnit}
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
    const [rows, setRows] = useState<PartnerModelPricingRow[]>([]);
    const [drafts, setDrafts] = useState<Record<string, string>>({});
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
    const changes = rows.flatMap((row) =>
        row.cells.flatMap((cell) => {
            const id = cellId(row.group_key, row.model, cell.condition);
            const draft = drafts[id];
            if (draft === undefined) return [];
            const ratio = draft.trim() === '' ? null : Number(draft);
            return ratio === cell[field]
                ? []
                : [{ group_key: row.group_key, model: row.model, condition: cell.condition, ratio }];
        }),
    );
    const invalid = changes.some(({ ratio }) => ratio !== null && (!Number.isFinite(ratio) || ratio <= 0));

    async function save() {
        setSaving(true);
        setError('');
        setSaved(false);
        try {
            const response = await fetch(endpoint, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prices: changes }),
            });
            const result = await response.json();
            if (!response.ok) throw new Error(result.message || (en ? 'Unable to save prices.' : '价格保存失败。'));
            setRows(result.prices);
            setDrafts({});
            setSaved(true);
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : en ? 'Unable to save prices.' : '价格保存失败。');
        } finally {
            setSaving(false);
        }
    }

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
                    disabled={!changes.length || changes.length > 100 || invalid || saving}
                    className="inline-flex items-center gap-2 rounded-lg bg-brand-accent px-3 py-2 text-sm text-white disabled:opacity-50"
                >
                    <Save size={15} aria-hidden />
                    {saving ? (en ? 'Saving…' : '保存中…') : en ? 'Save' : '保存'}
                    {changes.length ? ` (${changes.length})` : ''}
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
                    {en ? 'Enter a positive multiplier.' : '请输入大于 0 的倍率。'}
                </p>
            )}
            {changes.length > 100 && (
                <p role="alert" className="text-sm text-red-600">
                    {en ? 'Save up to 100 changes at a time.' : '每次最多保存 100 项改动。'}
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
                                    {side === 'retail' ? (en ? 'Wholesale' : '批发率') : en ? 'Retail' : '零售率'}
                                </th>
                                <th scope="col" className="p-3">
                                    {side === 'retail' ? (en ? 'Retail' : '零售率') : en ? 'Wholesale' : '批发率'}
                                </th>
                            </tr>
                        </thead>
                        {visible.map((row) => {
                            const modelDraft = drafts[cellId(row.group_key, row.model, '')];
                            const modelRatio =
                                modelDraft === undefined
                                    ? row.cells[0][field]
                                    : modelDraft.trim()
                                      ? Number(modelDraft)
                                      : null;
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
                                            (draft === undefined ? ratio : draft.trim() ? Number(draft) : null) ??
                                            inherited;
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
                                                    ) : (
                                                        <details>
                                                            <summary className="cursor-pointer">
                                                                {en ? 'Base pricing' : '基础价格'}
                                                            </summary>
                                                            {row.base_prices.map((base) => (
                                                                <div key={base.key} className="mt-1">
                                                                    {base.label} ¥{base.amount} /{' '}
                                                                    {base.unit === 'call'
                                                                        ? en
                                                                            ? 'request'
                                                                            : '次'
                                                                        : en
                                                                          ? '1M tokens'
                                                                          : '百万 token'}
                                                                </div>
                                                            ))}
                                                        </details>
                                                    )}
                                                </td>
                                                <td className="p-3">
                                                    <div className="font-mono">{opposite ?? '—'}</div>
                                                    <PriceAmounts
                                                        row={row}
                                                        conditionBase={cell.base_cny}
                                                        ratio={opposite}
                                                        en={en}
                                                    />
                                                </td>
                                                <td className="p-2">
                                                    <input
                                                        type="number"
                                                        step="any"
                                                        min="0"
                                                        aria-label={`${row.display_name} ${row.group_name} ${cell.label}`}
                                                        className={`${inputClass} w-28 text-right font-mono disabled:opacity-50`}
                                                        disabled={!allowed || saving}
                                                        value={draft ?? ratio?.toString() ?? ''}
                                                        placeholder={inherited?.toString() ?? '—'}
                                                        onChange={(event) => {
                                                            setDrafts((current) => ({
                                                                ...current,
                                                                [id]: event.target.value,
                                                            }));
                                                            setSaved(false);
                                                        }}
                                                    />
                                                    <PriceAmounts
                                                        row={row}
                                                        conditionBase={cell.base_cny}
                                                        ratio={priceRatio}
                                                        en={en}
                                                    />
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
