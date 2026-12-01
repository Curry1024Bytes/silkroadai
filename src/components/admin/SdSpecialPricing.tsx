'use client';

import { Fragment, useEffect, useState, type FormEvent } from 'react';
import { pricingNumberFromInput, pricingNumberInput } from '@/components/admin/pricing-number-input';

type PriceRow = {
    sku: string;
    model: string;
    resolution: string;
    reference: 'any' | 'with' | 'without';
    zone: 'activity' | 'official' | 'special';
    purchase: number | null;
    retail: number | null;
    version: string | null;
    costRevision: number | null;
    ready: boolean;
    reason: string | null;
    catalogPending: boolean;
};

type PriceField = 'purchase' | 'retail';
type Draft = { sku: string; purchase: string; retail: string };
const endpoint = '/api/admin/pricing/sd-special';
const zones = {
    activity: ['活动区', 'Activity'],
    official: ['官方版', 'Official'],
    special: ['限时特价', 'Limited offer'],
} as const;
const references = {
    any: ['有无参考视频同价', 'Same with or without reference video'],
    with: ['有参考视频', 'With reference video'],
    without: ['无参考视频', 'Without reference video'],
} as const;

function priceInput(value: string): number | null {
    if (!/^\d+(?:\.\d+)?$/.test(value.trim())) return null;
    const price = pricingNumberFromInput(value);
    return price !== null && price > 0 ? price : null;
}

function margin(purchase: number | null, retail: number | null, en: boolean) {
    return purchase == null || retail == null || retail <= 0
        ? '—'
        : new Intl.NumberFormat(en ? 'en' : 'zh-CN', { style: 'percent', maximumFractionDigits: 2 }).format(
              (retail - purchase) / retail,
          );
}

export default function SdSpecialPricing({ isDark, en }: { isDark: boolean; en: boolean }) {
    const [rows, setRows] = useState<PriceRow[] | null>(null);
    const [zone, setZone] = useState<PriceRow['zone'] | 'all'>('all');
    const [reload, setReload] = useState(0);
    const [draft, setDraft] = useState<Draft | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const lang = en ? 1 : 0;
    const requestError = en ? 'Unable to load prices. Please retry.' : '读取定价失败，请重试。';
    const saveError = en ? 'Unable to save prices. Please retry.' : '保存定价失败，请重试。';
    const syncLabel = en ? 'Sync displayed price' : '同步展示价';

    useEffect(() => {
        const controller = new AbortController();
        async function load() {
            try {
                const response = await fetch(endpoint, { cache: 'no-store', signal: controller.signal });
                const data = (await response.json().catch(() => null)) as {
                    rows?: PriceRow[];
                    message?: string;
                    error?: string;
                } | null;
                if (!response.ok || !Array.isArray(data?.rows)) {
                    throw new Error(data?.message || data?.error || requestError);
                }
                if (!controller.signal.aborted) setRows(data.rows);
            } catch (caught) {
                if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : requestError);
            }
        }
        void load();
        return () => controller.abort();
    }, [reload, requestError]);

    function refresh() {
        setDraft(null);
        setRows(null);
        setError('');
        setNotice('');
        setReload((value) => value + 1);
    }

    async function updateRow(row: PriceRow, update: Partial<Record<PriceField, number>>, syncing = false) {
        if (busy || !row.ready) return;
        setBusy(true);
        setNotice('');
        setError('');
        try {
            const response = await fetch(endpoint, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sku: row.sku,
                    ...update,
                    version: row.version,
                    costRevision: row.costRevision,
                }),
            });
            const data = (await response.json().catch(() => null)) as {
                row?: PriceRow;
                message?: string;
                error?: string;
            } | null;
            const saved = data?.row;
            if (!response.ok || saved?.sku !== row.sku) throw new Error(data?.message || data?.error || saveError);
            setRows((current) => current?.map((item) => (item.sku === saved.sku ? saved : item)) ?? null);
            setDraft(null);
            setNotice(
                syncing
                    ? en
                        ? `Synced the displayed price for ${saved.sku}.`
                        : `已同步 ${saved.sku} 的展示价。`
                    : en
                      ? `Saved ${saved.sku}.`
                      : `已保存 ${saved.sku}。`,
            );
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : saveError);
        } finally {
            setBusy(false);
        }
    }

    function save(event: FormEvent<HTMLFormElement>, row: PriceRow, values: Draft) {
        event.preventDefault();
        const update: Partial<Record<PriceField, number>> = {};
        for (const field of ['purchase', 'retail'] as const) {
            if (values[field].trim() === pricingNumberInput(row[field])) continue;
            const price = priceInput(values[field]);
            if (price === null) {
                setError(en ? 'Enter a positive price in CNY per second.' : '请输入大于零的每秒价格。');
                return;
            }
            if (price !== row[field]) update[field] = price;
        }
        if (Object.keys(update).length > 0) void updateRow(row, update);
    }

    const muted = isDark ? 'text-slate-400' : 'text-slate-600';
    const line = isDark ? 'border-slate-700' : 'border-slate-200';
    const control = `min-h-11 rounded-lg border px-3 text-sm focus-visible:outline-2 focus-visible:outline-emerald-500 disabled:cursor-not-allowed disabled:opacity-50 ${line} ${isDark ? 'bg-slate-900 text-slate-100' : 'bg-white text-slate-900'}`;
    const price = (value: number | null) => (value === null ? '—' : `¥${pricingNumberInput(value)}`);
    const labels = en
        ? { purchase: 'Purchase price', retail: 'Retail price', gross: 'Gross margin' }
        : { purchase: '采购价', retail: '零售价', gross: '毛利率' };
    const visibleRows = rows?.filter((row) => zone === 'all' || row.zone === zone);

    return (
        <section className="space-y-4" aria-busy={busy || (rows === null && !error)}>
            <p className={`m-0 text-sm ${muted}`}>
                {en
                    ? 'Edit purchase and retail prices separately in CNY per second. Manage partner wholesale prices under Admin → Tenants → Buy and sell prices.'
                    : '采购价和零售价独立填写，单位为元/秒。代理批发价在「后台 → 租户 → 买卖价」维护。'}
            </p>
            <div className="flex flex-wrap items-end gap-3">
                <label className="flex flex-col gap-1 text-sm">
                    {en ? 'Category' : '分类'}
                    <select
                        className={control}
                        value={zone}
                        disabled={busy}
                        onChange={(event) => {
                            setZone(event.target.value as typeof zone);
                        }}
                    >
                        <option value="all">{en ? 'All' : '全部'}</option>
                        {Object.entries(zones).map(([key, label]) => (
                            <option key={key} value={key}>
                                {label[lang]}
                            </option>
                        ))}
                    </select>
                </label>
                <button className={control} type="button" disabled={busy || (!rows && !error)} onClick={refresh}>
                    {en ? 'Refresh' : '刷新'}
                </button>
            </div>
            {error && (
                <p role="alert" className={`m-0 text-sm ${isDark ? 'text-red-300' : 'text-red-700'}`}>
                    {error}
                </p>
            )}
            {notice && (
                <p role="status" className={`m-0 text-sm ${muted}`}>
                    {notice}
                </p>
            )}
            {rows === null && !error && (
                <p role="status" className={`m-0 text-sm ${muted}`}>
                    {en ? 'Loading prices…' : '正在读取定价…'}
                </p>
            )}
            {visibleRows?.length === 0 && (
                <p className={`m-0 text-sm ${muted}`}>{en ? 'No models in this category.' : '该分类暂无型号。'}</p>
            )}
            {!!visibleRows?.length && (
                <div className={`overflow-x-auto rounded-xl border ${line}`}>
                    <table className="w-full min-w-[760px] text-left text-sm">
                        <caption className="sr-only">{en ? 'SD Special prices by SKU' : 'SD 特惠各规格定价'}</caption>
                        <thead className={`border-b text-xs ${line} ${muted}`}>
                            <tr>
                                {[
                                    en ? 'Model and SKU' : '模型与规格',
                                    en ? 'Category' : '分类',
                                    en ? 'Specification' : '分辨率与参考视频',
                                    labels.purchase,
                                    labels.retail,
                                    labels.gross,
                                    en ? 'Action' : '操作',
                                ].map((label) => (
                                    <th key={label} scope="col" className="px-3 py-3 font-medium">
                                        {label}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {visibleRows.map((row) => (
                                <Fragment key={row.sku}>
                                    <tr className={`border-b ${line}`}>
                                        <th scope="row" className="px-3 py-3 font-medium">
                                            {row.model}
                                            <code className={`block text-xs font-normal ${muted}`}>{row.sku}</code>
                                        </th>
                                        <td className="px-3 py-3">{zones[row.zone][lang]}</td>
                                        <td className="px-3 py-3">
                                            {row.resolution.toLowerCase() === '4k' ? '4K' : row.resolution}
                                            <span className={`block text-xs ${muted}`}>
                                                {references[row.reference][lang]}
                                            </span>
                                        </td>
                                        <td className="px-3 py-3 tabular-nums">{price(row.purchase)}</td>
                                        <td className="px-3 py-3 tabular-nums">{price(row.retail)}</td>
                                        <td className="px-3 py-3 tabular-nums">
                                            {margin(row.purchase, row.retail, en)}
                                        </td>
                                        <td className="px-3 py-2">
                                            {row.ready ? (
                                                <button
                                                    className={control}
                                                    type="button"
                                                    aria-label={en ? `Edit ${row.sku}` : `编辑 ${row.sku}`}
                                                    aria-expanded={draft?.sku === row.sku}
                                                    disabled={busy}
                                                    onClick={() => {
                                                        setError('');
                                                        setNotice('');
                                                        setDraft(
                                                            draft?.sku === row.sku
                                                                ? null
                                                                : {
                                                                      sku: row.sku,
                                                                      purchase: pricingNumberInput(row.purchase),
                                                                      retail: pricingNumberInput(row.retail),
                                                                  },
                                                        );
                                                    }}
                                                >
                                                    {en ? 'Edit' : '编辑'}
                                                </button>
                                            ) : (
                                                <span className={`text-xs ${muted}`}>
                                                    {en ? 'Setup pending' : (row.reason ?? '待配置')}
                                                </span>
                                            )}
                                        </td>
                                    </tr>
                                    {draft?.sku === row.sku && (
                                        <tr className={`border-b ${line}`}>
                                            <td colSpan={7} className="px-3 py-3">
                                                <form
                                                    onSubmit={(event) => save(event, row, draft)}
                                                    className="flex flex-wrap items-end gap-3"
                                                >
                                                    {(['purchase', 'retail'] as const).map((field) => (
                                                        <label key={field} className="flex flex-col gap-1">
                                                            {labels[field]}
                                                            <input
                                                                className={`${control} w-32 tabular-nums`}
                                                                type="text"
                                                                inputMode="decimal"
                                                                value={draft[field]}
                                                                disabled={busy}
                                                                onChange={(event) =>
                                                                    setDraft({ ...draft, [field]: event.target.value })
                                                                }
                                                            />
                                                        </label>
                                                    ))}
                                                    <button
                                                        className="min-h-11 rounded-lg bg-emerald-600 px-4 text-sm font-medium text-white hover:bg-emerald-700 focus-visible:outline-2 focus-visible:outline-emerald-500 disabled:opacity-50"
                                                        type="submit"
                                                        disabled={
                                                            busy ||
                                                            (draft.purchase.trim() ===
                                                                pricingNumberInput(row.purchase) &&
                                                                draft.retail.trim() === pricingNumberInput(row.retail))
                                                        }
                                                    >
                                                        {busy ? (en ? 'Saving…' : '保存中…') : en ? 'Save' : '保存'}
                                                    </button>
                                                    <button
                                                        className={control}
                                                        type="button"
                                                        disabled={busy}
                                                        onClick={() => setDraft(null)}
                                                    >
                                                        {en ? 'Cancel' : '取消'}
                                                    </button>
                                                    {row.catalogPending && row.retail !== null && (
                                                        <button
                                                            className={control}
                                                            type="button"
                                                            disabled={
                                                                busy ||
                                                                draft.purchase.trim() !==
                                                                    pricingNumberInput(row.purchase) ||
                                                                draft.retail.trim() !== pricingNumberInput(row.retail)
                                                            }
                                                            onClick={() => {
                                                                if (row.retail !== null) {
                                                                    void updateRow(row, { retail: row.retail }, true);
                                                                }
                                                            }}
                                                        >
                                                            {syncLabel}
                                                        </button>
                                                    )}
                                                </form>
                                            </td>
                                        </tr>
                                    )}
                                </Fragment>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </section>
    );
}
