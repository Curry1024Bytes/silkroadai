'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, ListChecks, LoaderCircle, RotateCw } from 'lucide-react';
import { BillingGroupSelect } from '@/components/admin/BillingGroupSelect';
import { BillingGroupLabel } from '@/components/admin/BillingGroupLabel';
import PricingReferencePicker, { type PricingReferenceSelection } from '@/components/admin/PricingReferencePicker';
import { PricingOverviewTable, overviewStatus } from '@/components/admin/PricingOverviewTable';
import { pricingNumberFromInput, pricingNumberInput } from '@/components/admin/pricing-number-input';
import type { BasePrice, EditableBasePrice } from '@/lib/admin/pricing-simple-core';
import { IMAGE_RESOLUTIONS, type ImageResolution } from '@/lib/admin/pricing-image-expression';
import { calculateCostPricing } from '@/lib/admin/pricing-cost';
import type { PricingCostConfig, StoredPricingCostRule } from '@/lib/admin/pricing-cost-types';
import type {
    LoggedBillLookup,
    RuntimeCheck,
    SaveResult,
    SimplePreview,
    SimplePricingView,
    SimpleTier,
    SimpleUpstreamModel,
    SimpleVideoQuote,
    SimpleVideoQuotePreview,
} from '@/lib/admin/pricing-simple';
import {
    cnyMatches,
    estimateBill,
    imageBillBase,
    margin,
    purchaseRateFromQuote,
    quotaMatches,
    type BillLine,
} from '@/lib/admin/pricing-bill-check';
import type { CatalogAmounts } from '@/lib/admin/pricing-simple-core';
import { catalogDetailLines, videoTokenSummaryCell } from '@/lib/models/catalog-pricing-details';
import { computeVideoQuote, type VideoQuoteCell, type VideoQuoteInput } from '@/lib/admin/pricing-video-quote';
import {
    videoTokenCombosForModel,
    videoTokenInputLabel,
    videoTokenKey,
} from '@/lib/admin/pricing-video-token-expression';

type Tab = 'tiers' | 'models' | 'overview' | 'check';

interface Props {
    isDark: boolean;
    en: boolean;
    mode?: 'full' | 'diagnostics';
}

class ApiError extends Error {}

async function api<T>(body?: Record<string, unknown>, endpoint = '/api/admin/pricing/simple'): Promise<T> {
    const response = await fetch(endpoint, {
        method: body ? 'POST' : 'GET',
        cache: 'no-store',
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const data = (await response.json().catch(() => null)) as (T & { message?: string }) | null;
    if (!response.ok || !data)
        throw new ApiError(
            data?.message ?? (response.status === 401 ? '登录已过期，请重新登录。' : '请求失败，请稍后重试。'),
        );
    return data;
}

function money(value: number | null | undefined): string {
    if (value === null || value === undefined) return '—';
    return `¥${Number(value.toFixed(4))}`;
}

function amountsLabel(amounts: CatalogAmounts | null, en: boolean): string {
    if (!amounts) return '—';
    if (amounts.billing_details?.mode === 'video_token') {
        const cell = videoTokenSummaryCell(amounts.billing_details);
        return `${cell.resolution} ${videoTokenInputLabel(cell.video_input, en)} ${money(cell.price)}${en ? '/1M' : '/百万'} · ${en ? `${amounts.billing_details.cells.length} cells` : `共 ${amounts.billing_details.cells.length} 档`}`;
    }
    if (amounts.billing_details && amounts.billing_details.mode !== 'tiered_token')
        return catalogDetailLines(amounts.billing_details, en).join(' · ');
    if (amounts.per_image_cny !== null) return `${money(amounts.per_image_cny)}${en ? '/call' : '/次'}`;
    return `${money(amounts.input_cny_per_1m)} / ${money(amounts.output_cny_per_1m)}`;
}

export default function SimplePricing({ isDark, en, mode = 'full' }: Props) {
    const [tab, setTab] = useState<Tab>(mode === 'diagnostics' ? 'overview' : 'tiers');
    const [view, setView] = useState<SimplePricingView | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');

    const load = useCallback(async () => {
        setLoading(true);
        try {
            setView(await api<SimplePricingView>());
            setError('');
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : '加载失败。');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- initial fetch
        void load();
    }, [load]);

    const saved = (result: SaveResult) => {
        const message =
            result.unchanged && result.catalog_rows === 0
                ? en
                    ? 'Nothing changed.'
                    : '没有变化。'
                : en
                  ? `Saved. new-api keys written: ${result.written_keys.join(', ') || 'none'}; catalog rows: ${result.catalog_rows}.`
                  : `已保存并核对。写入 new-api:${result.written_keys.join('、') || '无'};更新目录价 ${result.catalog_rows} 行。`;
        setNotice(
            [
                message,
                result.pending_catalog_mappings
                    ? en
                        ? `${result.pending_catalog_mappings} catalog mappings still await sync.`
                        : `${result.pending_catalog_mappings} 项模型分组仍待同步。`
                    : '',
                result.partner_sync_pending
                    ? en
                        ? `${result.partner_sync_pending} partner pricing updates await verification.`
                        : `${result.partner_sync_pending} 个代理的计费规则仍待核对。`
                    : '',
            ]
                .filter(Boolean)
                .join(' '),
        );
        void load();
    };

    const card = isDark ? 'border-slate-700 bg-slate-800/70' : 'border-slate-200 bg-white shadow-sm';
    const muted = isDark ? 'text-slate-400' : 'text-slate-500';
    const tabs: Array<[Tab, string, string]> = [
        ['tiers', '档次与利润', 'Tiers & margin'],
        [
            'models',
            mode === 'diagnostics' ? '计费基准配置' : '模型基础价',
            mode === 'diagnostics' ? 'Base rates' : 'Model base prices',
        ],
        ['overview', '价格总览', 'Overview'],
        ['check', '计费核对', 'Bill check'],
    ];
    const mismatches = useMemo(
        () =>
            view?.models.reduce(
                (sum, model) => sum + model.cells.filter((cell) => overviewStatus(cell) === 'issue').length,
                0,
            ) ?? 0,
        [view],
    );

    return (
        <div className="space-y-4">
            <p className={mode === 'diagnostics' ? 'sr-only' : `text-xs ${muted}`}>
                {mode === 'diagnostics'
                    ? en
                        ? 'Verify live new-api billing, catalog snapshots and underlying model bases. Edit day-to-day purchase and retail prices in Model pricing.'
                        : '核查 new-api 实际计费、目录价格和模型计费基准。日常采购价与主站售价在统一定价中维护。'
                    : en
                      ? 'Customer price = model base price (official $) × sell rate; our cost = base price × buy rate. Saving a price writes new-api immediately and verifies it.'
                      : '客户价 = 模型基础价(官方 $)× 售价率；我们的成本 = 基础价 × 进货率。改价保存即写入 new-api 并回读核对，立刻生效。'}
            </p>
            {error && (
                <div
                    role="alert"
                    className={`rounded-lg border p-3 text-sm ${isDark ? 'border-red-800 bg-red-950/50 text-red-400' : 'border-red-200 bg-red-50 text-red-600'}`}
                >
                    {error}
                </div>
            )}
            {notice && (
                <div
                    role="status"
                    className={`rounded-lg border p-3 text-sm ${isDark ? 'border-emerald-800 bg-emerald-950/40 text-emerald-300' : 'border-emerald-200 bg-emerald-50 text-emerald-700'}`}
                >
                    {notice}
                    <button type="button" onClick={() => setNotice('')} className="ml-2 opacity-60 hover:opacity-100">
                        ✕
                    </button>
                </div>
            )}
            <div
                className={`flex flex-wrap items-center justify-between gap-x-2 border-b ${isDark ? 'border-slate-700' : 'border-slate-200'}`}
            >
                <div role="tablist" className="flex flex-wrap gap-x-3 sm:gap-x-6">
                    {tabs
                        .filter(([key]) => mode === 'full' || key !== 'tiers')
                        .map(([key, zh, english]) => (
                            <button
                                key={key}
                                type="button"
                                role="tab"
                                aria-selected={tab === key}
                                onClick={() => setTab(key)}
                                className={[
                                    'min-h-11 cursor-pointer border-b-2 px-0.5 text-xs font-medium transition-colors sm:text-sm',
                                    tab === key
                                        ? isDark
                                            ? 'border-emerald-400 text-emerald-300'
                                            : 'border-emerald-600 text-emerald-700'
                                        : isDark
                                          ? 'border-transparent text-slate-300 hover:text-white'
                                          : 'border-transparent text-slate-600 hover:text-slate-950',
                                ].join(' ')}
                            >
                                {en ? english : zh}
                                {key === 'overview' && tab !== 'overview' && mismatches > 0 && (
                                    <span className="ml-1 tabular-nums">
                                        {en ? `(${mismatches})` : `(${mismatches} 待处理)`}
                                    </span>
                                )}
                            </button>
                        ))}
                </div>
                <button
                    type="button"
                    onClick={() => void load()}
                    disabled={loading}
                    aria-label={en ? 'Refresh' : '刷新'}
                    title={en ? 'Refresh' : '刷新'}
                    className={`ml-auto inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-1.5 text-sm disabled:opacity-60 ${muted}`}
                >
                    <RotateCw size={15} aria-hidden className={loading ? 'animate-spin' : ''} />
                    <span className="hidden sm:inline">{en ? 'Refresh' : '刷新'}</span>
                </button>
            </div>
            <div className={tab === 'overview' ? 'min-w-0' : `rounded-xl border p-4 ${card}`}>
                {loading && !view ? (
                    <p className={`py-8 text-center ${muted}`}>{en ? 'Loading…' : '加载中…'}</p>
                ) : !view ? null : tab === 'tiers' ? (
                    <TiersPanel
                        view={view}
                        en={en}
                        isDark={isDark}
                        onSaved={saved}
                        onError={setError}
                        onReload={() => void load()}
                    />
                ) : tab === 'models' ? (
                    <ModelsPanel view={view} en={en} isDark={isDark} onSaved={saved} onError={setError} />
                ) : tab === 'check' ? (
                    <BillCheckPanel view={view} en={en} isDark={isDark} onSaved={saved} onError={setError} />
                ) : (
                    <OverviewPanel view={view} en={en} isDark={isDark} onSaved={saved} onError={setError} />
                )}
            </div>
        </div>
    );
}

interface PanelProps {
    view: SimplePricingView;
    en: boolean;
    isDark: boolean;
    onSaved: (result: SaveResult) => void;
    onError: (message: string) => void;
}

function inputCls(isDark: boolean) {
    return `w-28 rounded border px-2 py-1 text-sm ${isDark ? 'border-slate-600 bg-slate-900 text-slate-100' : 'border-slate-300 bg-white'}`;
}

function buttonCls(kind: 'primary' | 'plain', isDark: boolean) {
    return kind === 'primary'
        ? 'rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50'
        : `rounded-lg border px-3 py-1.5 text-xs font-medium disabled:opacity-50 ${isDark ? 'border-slate-600 text-slate-200' : 'border-slate-300 text-slate-700'}`;
}

function PreviewBox({
    preview,
    tiers,
    en,
    isDark,
    busy,
    onConfirm,
    onCancel,
}: {
    preview: SimplePreview;
    tiers: SimpleTier[];
    en: boolean;
    isDark: boolean;
    busy: boolean;
    onConfirm: () => void;
    onCancel: () => void;
}) {
    const muted = isDark ? 'text-slate-400' : 'text-slate-500';
    const changed = preview.rows.filter((row) => amountsLabel(row.before, en) !== amountsLabel(row.after, en));
    const tiersByKey = new Map(tiers.map((tier) => [tier.key, tier]));
    return (
        <div
            className={`mt-3 rounded-lg border p-3 text-sm ${isDark ? 'border-amber-700 bg-amber-950/20' : 'border-amber-200 bg-amber-50'}`}
        >
            {preview.unchanged ? (
                <p>{en ? 'new-api already has these values.' : 'new-api 已经是这个值，无需写入。'}</p>
            ) : (
                <p className="font-medium">
                    {en ? `${changed.length} customer price(s) will change:` : `将影响 ${changed.length} 个客户价:`}
                </p>
            )}
            {preview.warnings.map((warning) => (
                <p key={warning} className="mt-1 text-amber-600">
                    ⚠ {warning}
                </p>
            ))}
            {changed.length > 0 && (
                <table className="mt-2 w-full text-xs">
                    <thead className={muted}>
                        <tr>
                            <th className="py-1 text-left">{en ? 'Model' : '模型'}</th>
                            <th className="py-1 text-left">{en ? 'Tier' : '档次'}</th>
                            <th className="py-1 text-right">{en ? 'Before (in/out per 1M)' : '原价(入/出 每百万)'}</th>
                            <th className="py-1 text-right">{en ? 'After' : '新价'}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {changed.map((row) => {
                            const tier = tiersByKey.get(row.tier);
                            return (
                                <tr key={`${row.model_id}:${row.tier}`}>
                                    <td className="py-1">{row.display_name}</td>
                                    <td className="py-1">
                                        <BillingGroupLabel
                                            name={tier?.newapi_group ?? row.tier}
                                            description={tier?.display_name}
                                        />
                                    </td>
                                    <td className="py-1 text-right">{amountsLabel(row.before, en)}</td>
                                    <td className="py-1 text-right font-medium">{amountsLabel(row.after, en)}</td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            )}
            <div className="mt-3 flex gap-2">
                <button type="button" className={buttonCls('primary', isDark)} disabled={busy} onClick={onConfirm}>
                    {busy ? (en ? 'Saving…' : '保存中…') : en ? 'Confirm and save' : '确认保存'}
                </button>
                <button type="button" className={buttonCls('plain', isDark)} disabled={busy} onClick={onCancel}>
                    {en ? 'Cancel' : '取消'}
                </button>
            </div>
        </div>
    );
}

// ── Tiers ──

function percent(value: number): string {
    return `${Number((value * 100).toFixed(1))}%`;
}

function MarginLabel({ purchase, sell, en }: { purchase: number | null; sell: number | null; en: boolean }) {
    const result = margin(purchase, sell);
    if (!result) return <span className="text-slate-400">—</span>;
    return (
        <span className={result.gross < 0 ? 'text-red-500' : ''}>
            ×{Number(result.multiple.toFixed(2))}
            <span className="ml-1 text-xs opacity-70">
                {en ? 'margin' : '毛利'} {percent(result.gross)}
            </span>
        </span>
    );
}

function PurchaseRateEditor({
    tier,
    en,
    isDark,
    onSaved,
    onError,
    onClose,
}: {
    tier: SimpleTier;
    en: boolean;
    isDark: boolean;
    onSaved: () => void;
    onError: (message: string) => void;
    onClose: () => void;
}) {
    const [rate, setRate] = useState(pricingNumberInput(tier.purchase_rate));
    const [credits, setCredits] = useState('');
    const [channelRatio, setChannelRatio] = useState('');
    const [busy, setBusy] = useState(false);
    const muted = isDark ? 'text-slate-400' : 'text-slate-500';
    const quoted = purchaseRateFromQuote(Number(credits), Number(channelRatio));
    const draft = pricingNumberFromInput(rate, tier.purchase_rate ?? undefined);

    const save = async (value: number | null) => {
        if (value !== null && !(value > 0)) return onError(en ? 'Enter a positive rate.' : '请输入大于 0 的进货率。');
        setBusy(true);
        onError('');
        try {
            await api({ action: 'save_purchase_rate', group_id: tier.id, purchase_rate: value });
            onSaved();
        } catch (caught) {
            onError(caught instanceof Error ? caught.message : '保存失败。');
        } finally {
            setBusy(false);
        }
    };

    return (
        <div
            className={`mt-3 space-y-3 rounded-lg border p-3 text-sm ${isDark ? 'border-slate-600 bg-slate-900/40' : 'border-slate-200 bg-slate-50'}`}
        >
            <div>
                <p className="font-medium">{en ? 'Buy rate' : '进货率'}</p>
                <BillingGroupLabel name={tier.newapi_group} description={tier.display_name} />
                <p className={`mt-1 text-xs ${muted}`}>
                    {en
                        ? '¥ we pay the upstream per official $1. Used for margins only; never changes billing.'
                        : '上游每 1 美元官方价我们付多少元。只用于算利润和核对上游，不影响扣费。多个上游填最贵的。'}
                </p>
            </div>
            <div className="flex flex-wrap items-end gap-3">
                <Field
                    label={en ? 'Buy rate (¥/$1)' : '进货率(¥/$1)'}
                    value={rate}
                    onChange={setRate}
                    isDark={isDark}
                />
                <span className={`pb-1 text-xs ${muted}`}>{en ? 'or from a quote:' : '或按上游报价换算:'}</span>
                <Field
                    label={en ? 'Credits per ¥1 recharge' : '充值 ¥1 得额度'}
                    value={credits}
                    onChange={setCredits}
                    isDark={isDark}
                />
                <Field
                    label={en ? 'Channel ratio' : '渠道倍率'}
                    value={channelRatio}
                    onChange={setChannelRatio}
                    isDark={isDark}
                />
                <button
                    type="button"
                    className={buttonCls('plain', isDark)}
                    disabled={quoted === null}
                    onClick={() => setRate(pricingNumberInput(Number(quoted!.toFixed(6))))}
                >
                    {quoted === null ? (en ? 'Use' : '填入') : `${en ? 'Use' : '填入'} ${Number(quoted.toFixed(6))}`}
                </button>
            </div>
            <p className={`text-xs ${muted}`}>
                {en ? 'With sell rate' : '按当前售价率'} {tier.ratio ?? '?'}:{' '}
                <MarginLabel purchase={draft} sell={tier.ratio} en={en} />
            </p>
            <div className="flex gap-2">
                <button
                    type="button"
                    className={buttonCls('primary', isDark)}
                    disabled={busy || draft === null}
                    onClick={() => void save(draft)}
                >
                    {busy ? (en ? 'Saving…' : '保存中…') : en ? 'Save' : '保存'}
                </button>
                {tier.purchase_rate !== null && (
                    <button
                        type="button"
                        className={buttonCls('plain', isDark)}
                        disabled={busy}
                        onClick={() => void save(null)}
                    >
                        {en ? 'Clear' : '清空'}
                    </button>
                )}
                <button type="button" className={buttonCls('plain', isDark)} disabled={busy} onClick={onClose}>
                    {en ? 'Cancel' : '取消'}
                </button>
            </div>
        </div>
    );
}

function TiersPanel({ view, en, isDark, onSaved, onError, onReload }: PanelProps & { onReload: () => void }) {
    const [drafts, setDrafts] = useState<Record<string, string>>({});
    const [preview, setPreview] = useState<{ id: string; ratio: number; data: SimplePreview } | null>(null);
    const [editing, setEditing] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const muted = isDark ? 'text-slate-400' : 'text-slate-500';
    const editingTier = view.tiers.find((tier) => tier.id === editing) ?? null;

    const requestPreview = async (id: string) => {
        const ratio = Number(drafts[id]);
        if (!Number.isFinite(ratio) || ratio <= 0)
            return onError(en ? 'Enter a positive ratio.' : '请输入大于 0 的倍率。');
        setBusy(true);
        onError('');
        try {
            const { preview: data } = await api<{ preview: SimplePreview }>({
                action: 'preview_tier',
                group_id: id,
                ratio,
            });
            setEditing(null);
            setPreview({ id, ratio, data });
        } catch (caught) {
            onError(caught instanceof Error ? caught.message : '预览失败。');
        } finally {
            setBusy(false);
        }
    };
    const confirm = async () => {
        if (!preview) return;
        const tier = view.tiers.find((row) => row.id === preview.id);
        setBusy(true);
        onError('');
        try {
            const { result } = await api<{ result: SaveResult }>({
                action: 'save_tier',
                group_id: preview.id,
                ratio: preview.ratio,
                expected_ratio: tier?.ratio ?? null,
            });
            setPreview(null);
            setDrafts((previous) => ({ ...previous, [preview.id]: '' }));
            onSaved(result);
        } catch (caught) {
            onError(caught instanceof Error ? caught.message : '保存失败。');
        } finally {
            setBusy(false);
        }
    };

    return (
        <div>
            <p className={`mb-3 text-xs ${muted}`}>
                {en
                    ? 'Buy rate = ¥ we pay per official $1; sell rate = ¥ the tier charges per official $1 (new-api group ratio). Profit multiple = sell ÷ buy.'
                    : '进货率 = 上游每 1 美元官方价我们付多少元(只记账，不影响扣费);售价率 = 该档每 1 美元官方价收客户多少元(即 new-api 分组倍率，改了立刻生效)。利润倍数 = 售价率 ÷ 进货率。'}
            </p>
            <div className="overflow-x-auto">
                <table className="w-full text-sm">
                    <thead className={muted}>
                        <tr>
                            <th className="py-2 text-left">{en ? 'Tier' : '档次'}</th>
                            <th className="py-2 text-right">{en ? 'Keys / custom' : '在用 Key / 专属'}</th>
                            <th className="py-2 text-right">{en ? 'Buy rate' : '进货率'}</th>
                            <th className="py-2 text-right">{en ? 'Sell rate' : '售价率'}</th>
                            <th className="py-2 text-right">{en ? 'Profit' : '利润'}</th>
                            <th className="py-2 text-right">{en ? 'New sell rate' : '改售价率'}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {view.tiers.map((tier) => (
                            <tr
                                key={tier.id}
                                className={isDark ? 'border-t border-slate-700' : 'border-t border-slate-100'}
                            >
                                <td className="py-2">
                                    <BillingGroupLabel
                                        name={tier.newapi_group}
                                        description={tier.display_name}
                                        className="font-medium"
                                    />
                                    <div className={`text-xs ${muted}`}>
                                        {tier.model_count} {en ? 'models' : '个模型'}
                                    </div>
                                </td>
                                <td className="py-2 text-right">
                                    {tier.active_keys}
                                    <span className={muted}> / {tier.customer_overrides}</span>
                                </td>
                                <td className="py-2 text-right">
                                    <button
                                        type="button"
                                        className="underline decoration-dotted underline-offset-2"
                                        onClick={() => {
                                            setPreview(null);
                                            setEditing(tier.id);
                                        }}
                                    >
                                        {tier.purchase_rate ?? (
                                            <span className="text-amber-500">{en ? 'set' : '未填'}</span>
                                        )}
                                    </button>
                                </td>
                                <td className="py-2 text-right font-medium">
                                    {tier.ratio ?? <span className="text-red-500">{en ? 'missing' : '缺失'}</span>}
                                </td>
                                <td className="py-2 text-right">
                                    <MarginLabel purchase={tier.purchase_rate} sell={tier.ratio} en={en} />
                                </td>
                                <td className="py-2 text-right">
                                    {tier.sale_rules_managed ? (
                                        <span className={`text-xs ${muted}`}>
                                            {en ? 'Set by sale rules' : '由售卖规则定价，请在「售卖规则」中修改'}
                                        </span>
                                    ) : (
                                        <div className="flex justify-end gap-2">
                                            <input
                                                aria-label={
                                                    en ? `${tier.newapi_group} ratio` : `${tier.newapi_group} 售价率`
                                                }
                                                inputMode="decimal"
                                                className={inputCls(isDark)}
                                                value={drafts[tier.id] ?? ''}
                                                placeholder={tier.ratio === null ? '' : String(tier.ratio)}
                                                onChange={(event) =>
                                                    setDrafts({ ...drafts, [tier.id]: event.target.value })
                                                }
                                            />
                                            <button
                                                type="button"
                                                className={buttonCls('plain', isDark)}
                                                disabled={busy || !drafts[tier.id]}
                                                onClick={() => void requestPreview(tier.id)}
                                            >
                                                {en ? 'Preview' : '预览'}
                                            </button>
                                        </div>
                                    )}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {editingTier && (
                <PurchaseRateEditor
                    key={editingTier.id}
                    tier={editingTier}
                    en={en}
                    isDark={isDark}
                    onError={onError}
                    onClose={() => setEditing(null)}
                    onSaved={() => {
                        setEditing(null);
                        onReload();
                    }}
                />
            )}
            {preview && (
                <PreviewBox
                    preview={preview.data}
                    tiers={view.tiers}
                    en={en}
                    isDark={isDark}
                    busy={busy}
                    onConfirm={() => void confirm()}
                    onCancel={() => setPreview(null)}
                />
            )}
        </div>
    );
}

// ── Models ──

interface TierDraft {
    max: string;
    inclusive: boolean;
    input: string;
    output: string;
    cache_read: string;
    cache_write: string;
    cache_write_1h: string;
    cache_write_12h: string;
    audio_input: string;
}

interface ModelDraft {
    mode: BasePrice['mode'];
    input: string;
    output: string;
    cache_read: string;
    cache_write: string;
    price: string;
    tiers: TierDraft[];
    imagePrices: Record<ImageResolution, string>;
}

const text = pricingNumberInput;

function draftFrom(base: BasePrice | null, modality: string, imageFactor = 1): ModelDraft {
    const empty: ModelDraft = {
        mode: modality === 'image' || modality === 'video' ? 'per_call' : 'token',
        input: '',
        output: '',
        cache_read: '',
        cache_write: '',
        price: '',
        tiers: [],
        imagePrices: { '1K': '', '2K': '', '4K': '' },
    };
    // Video-token matrices are edited only through VideoQuoteEditor.
    if (!base || base.mode === 'video_token') return empty;
    if (base.mode === 'token')
        return {
            ...empty,
            mode: 'token',
            input: text(base.input),
            output: text(base.output),
            cache_read: text(base.cache_read),
            cache_write: text(base.cache_write),
        };
    if (base.mode === 'per_call') return { ...empty, mode: 'per_call', price: text(base.price) };
    if (base.mode === 'image_resolution')
        return {
            ...empty,
            mode: 'image_resolution',
            imagePrices: {
                '1K': text((base.cells.find((cell) => cell.resolution === '1K')?.price ?? 0) * imageFactor),
                '2K': text((base.cells.find((cell) => cell.resolution === '2K')?.price ?? 0) * imageFactor),
                '4K': text((base.cells.find((cell) => cell.resolution === '4K')?.price ?? 0) * imageFactor),
            },
        };
    return {
        ...empty,
        mode: 'tiered',
        tiers: base.tiers.map((tier) => ({
            max: tier.max_input_tokens === null ? '' : String(tier.max_input_tokens),
            inclusive: tier.max_inclusive,
            input: text(tier.rates.input),
            output: text(tier.rates.output),
            cache_read: text(tier.rates.cache_read),
            cache_write: text(tier.rates.cache_write),
            cache_write_1h: text(tier.rates.cache_write_1h),
            cache_write_12h: text(tier.rates.cache_write_12h ?? null),
            audio_input: text(tier.rates.audio_input ?? null),
        })),
    };
}

function baseFrom(draft: ModelDraft, imageFactor = 1): EditableBasePrice {
    const value = (raw: string) => pricingNumberFromInput(raw) ?? Number.NaN;
    const optional = (raw: string) => (raw.trim() ? value(raw) : null);
    if (draft.mode === 'per_call') return { mode: 'per_call', price: value(draft.price) };
    if (draft.mode === 'image_resolution')
        return {
            mode: 'image_resolution',
            cells: IMAGE_RESOLUTIONS.map((resolution) => ({
                resolution,
                price: value(draft.imagePrices[resolution]) / imageFactor,
            })),
            fallbackResolution: '4K',
        };
    if (draft.mode === 'token')
        return {
            mode: 'token',
            input: value(draft.input),
            output: value(draft.output),
            cache_read: optional(draft.cache_read),
            cache_write: optional(draft.cache_write),
        };
    return {
        mode: 'tiered',
        tiers: draft.tiers.map((tier, index) => ({
            max_input_tokens: index === draft.tiers.length - 1 ? null : Math.round(value(tier.max)),
            max_inclusive: index === draft.tiers.length - 1 ? false : tier.inclusive,
            rates: {
                input: value(tier.input),
                output: value(tier.output),
                cache_read: optional(tier.cache_read),
                cache_write: optional(tier.cache_write),
                cache_write_1h: optional(tier.cache_write_1h),
                cache_write_12h: optional(tier.cache_write_12h),
                audio_input: optional(tier.audio_input),
            },
        })),
    };
}

function baseSummary(base: BasePrice | null, en: boolean, model?: string): string {
    if (!base) return en ? 'Unpriced' : '未定价';
    if (base.mode === 'per_call' && base.unit === 'image') return `$${base.price}${en ? '/image' : '/张'}`;
    if (base.mode === 'per_call') return `$${base.price}${en ? '/call' : '/次'}`;
    if (base.mode === 'image_resolution')
        return base.cells.map((cell) => `${cell.resolution} $${cell.price}`).join(' · ');
    if (base.mode === 'token') return `$${base.input} / $${base.output}`;
    if (base.mode === 'video_token') {
        const count = videoTokenCombosForModel(model).length;
        return en ? `Video · ${count} cells` : `视频 · ${count} 档`;
    }
    return `${en ? 'Tiered' : '阶梯'} ×${base.tiers.length} · $${base.tiers[0].rates.input} / $${base.tiers[0].rates.output}`;
}

function ModelsPanel({ view, en, isDark, onSaved, onError }: PanelProps) {
    const [query, setQuery] = useState('');
    const [selected, setSelected] = useState<string | null>(null);
    const muted = isDark ? 'text-slate-400' : 'text-slate-500';
    const tiersByKey = new Map(view.tiers.map((tier) => [tier.key, tier]));
    const models = view.upstream_models.filter((model) => {
        const q = query.trim().toLowerCase();
        return (
            !q ||
            model.name.toLowerCase().includes(q) ||
            model.used_by.some(
                (use) => use.display_name.toLowerCase().includes(q) || use.slug.toLowerCase().includes(q),
            )
        );
    });
    const current = view.upstream_models.find((model) => model.name === selected) ?? null;

    return (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
            <div>
                <input
                    aria-label="search models"
                    className={`mb-3 w-full rounded border px-2 py-1.5 text-sm ${isDark ? 'border-slate-600 bg-slate-900 text-slate-100' : 'border-slate-300'}`}
                    placeholder={en ? 'Search model' : '搜索模型'}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                />
                <p className={`mb-2 text-xs ${muted}`}>
                    {en
                        ? 'Base price in official $ (per 1M tokens, or per call). One price per upstream model, shared by every tier.'
                        : '基础价按官方美元填写(每百万 token 或每次)。每个上游模型只有一个基础价，所有档次共用。'}
                </p>
                <ul className="max-h-[32rem] space-y-1 overflow-y-auto text-sm">
                    {models.map((model) => (
                        <li key={model.name}>
                            <button
                                type="button"
                                onClick={() => setSelected(model.name)}
                                className={[
                                    'w-full rounded-lg px-3 py-2 text-left',
                                    selected === model.name
                                        ? 'bg-indigo-800 text-white'
                                        : isDark
                                          ? 'hover:bg-slate-700/50'
                                          : 'hover:bg-slate-100',
                                ].join(' ')}
                            >
                                <div className="flex justify-between gap-2">
                                    <span className="truncate font-medium">
                                        {model.used_by[0]?.display_name ?? model.name}
                                    </span>
                                    <span className={model.base ? '' : 'text-amber-500'}>
                                        {model.read_only
                                            ? model.read_only_kind === 'plugin'
                                                ? en
                                                    ? 'Channel pricing'
                                                    : '渠道计费'
                                                : model.read_only_kind === 'time_of_day'
                                                  ? en
                                                      ? 'Peak / off-peak'
                                                      : '分时段计费'
                                                  : model.read_only_kind === 'request_rule'
                                                    ? en
                                                        ? 'Request-based pricing'
                                                        : '按请求参数计费'
                                                    : en
                                                      ? 'Media pricing'
                                                      : '图片／视频计费'
                                            : baseSummary(model.base, en, model.name)}
                                    </span>
                                </div>
                                <span className="block truncate text-xs opacity-70">{model.name}</span>
                                <span className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                                    {[...new Set(model.used_by.map((use) => use.tier))].map((key) => {
                                        const tier = tiersByKey.get(key);
                                        return (
                                            <BillingGroupLabel
                                                key={key}
                                                name={tier?.newapi_group ?? key}
                                                description={tier?.display_name}
                                                className="min-w-0 wrap-anywhere"
                                            />
                                        );
                                    })}
                                </span>
                            </button>
                        </li>
                    ))}
                </ul>
            </div>
            <div>
                {current?.read_only ? (
                    <p className={`py-8 text-sm ${muted}`}>
                        {current.read_only_kind === 'plugin' && en
                            ? 'This model uses a channel tariff. Manage its rates in Model pricing.'
                            : current.error}
                    </p>
                ) : current?.base?.mode === 'video_token' && current.video_quote ? (
                    <VideoQuoteEditor
                        key={`${current.name}:${current.state}:${current.video_quote.rule?.revision ?? 0}`}
                        model={current}
                        view={view}
                        en={en}
                        isDark={isDark}
                        onSaved={onSaved}
                        onError={onError}
                    />
                ) : current ? (
                    <ModelEditor
                        key={`${current.name}:${current.state}`}
                        model={current}
                        view={view}
                        en={en}
                        isDark={isDark}
                        onSaved={onSaved}
                        onError={onError}
                    />
                ) : (
                    <p className={`py-8 text-center text-sm ${muted}`}>
                        {en ? 'Select a model to edit.' : '选择左侧模型进行编辑。'}
                    </p>
                )}
            </div>
        </div>
    );
}

function ModelUses({
    model,
    tiers,
    en,
    muted,
}: {
    model: SimpleUpstreamModel;
    tiers: SimpleTier[];
    en: boolean;
    muted: string;
}) {
    const tiersByKey = new Map(tiers.map((tier) => [tier.key, tier]));
    return (
        <div className="text-xs">
            <p className={muted}>{en ? 'Used by' : '使用它的模型'}</p>
            <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                {model.used_by.map((use) => {
                    const tier = tiersByKey.get(use.tier);
                    return (
                        <li
                            key={`${use.model_id}:${use.tier}`}
                            className="flex min-w-0 items-start gap-2 wrap-anywhere"
                        >
                            <span>{use.display_name}</span>
                            <BillingGroupLabel name={tier?.newapi_group ?? use.tier} description={tier?.display_name} />
                        </li>
                    );
                })}
            </ul>
        </div>
    );
}

function Field({
    label,
    value,
    onChange,
    isDark,
    placeholder,
}: {
    label: string;
    value: string;
    onChange: (value: string) => void;
    isDark: boolean;
    placeholder?: string;
}) {
    return (
        <label className="flex flex-col gap-1 text-xs">
            <span>{label}</span>
            <input
                aria-label={label}
                inputMode="decimal"
                className={inputCls(isDark)}
                value={value}
                placeholder={placeholder}
                onChange={(event) => onChange(event.target.value)}
            />
        </label>
    );
}

function ImagePurchasePrices({
    model,
    view,
    en,
    isDark,
    onError,
    prices,
    imageFactor,
}: PanelProps & {
    model: SimpleUpstreamModel;
    prices: Record<ImageResolution, string>;
    imageFactor: number;
}) {
    const [rules, setRules] = useState<StoredPricingCostRule[] | null>(null);
    const [costs, setCosts] = useState<Record<string, Record<ImageResolution, string>>>({});
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);
    const uses = model.used_by;
    const endpoint = '/api/admin/pricing/costs';
    useEffect(() => {
        let mounted = true;
        void api<{ rules: StoredPricingCostRule[] }>(undefined, endpoint)
            .then(({ rules: records }) => {
                if (!mounted) return;
                setRules(records);
                setCosts(
                    Object.fromEntries(
                        uses.map((use) => {
                            const rule = records.find(
                                (item) =>
                                    item.model_id === use.model_id &&
                                    item.tier === use.tier &&
                                    item.mapping_current &&
                                    item.config.basis === 'image',
                            );
                            const lines = rule ? calculateCostPricing(rule.config).lines : [];
                            return [
                                use.model_id + '/' + use.tier,
                                Object.fromEntries(
                                    IMAGE_RESOLUTIONS.map((resolution) => {
                                        const variant = rule?.config.variants.find(
                                            (item) => item.resolution.toUpperCase() === resolution,
                                        );
                                        const cost = lines.find((line) => line.key === variant?.key)?.cost;
                                        return [resolution, text(cost ?? null)];
                                    }),
                                ),
                            ];
                        }),
                    ) as Record<string, Record<ImageResolution, string>>,
                );
            })
            .catch((error: Error) => onError(error.message));
        return () => {
            mounted = false;
        };
    }, [model.name, onError, uses]);
    const persist = async () => {
        if (!rules) return;
        setSaving(true);
        setSaved(false);
        try {
            const drafts = uses.map((use) => {
                const values = costs[use.model_id + '/' + use.tier];
                const existing = rules.find((rule) => rule.model_id === use.model_id && rule.tier === use.tier);
                const config: PricingCostConfig = {
                    version: 1,
                    basis: 'image',
                    currency: 'cny',
                    credits_per_cny: 1,
                    upstream_multiplier: 1,
                    markup_percent: 0,
                    source_note: existing?.config.source_note ?? '',
                    token_rates: { input: null, output: null, cache_read: null, cache_write: null },
                    variants: IMAGE_RESOLUTIONS.map((resolution) => {
                        const price = pricingNumberFromInput(values?.[resolution] ?? '');
                        if (price === null || !Number.isFinite(price) || price <= 0)
                            throw new Error(en ? 'Enter all three purchase prices.' : '请填写三档采购价。');
                        return {
                            key: resolution.toLowerCase(),
                            label: resolution,
                            resolution,
                            audio: 'any',
                            reference_video: 'any',
                            price,
                            minimum_units: 1,
                            step_units: 1,
                        };
                    }),
                };
                return {
                    model_id: use.model_id,
                    tier: use.tier,
                    expected_revision: existing?.revision ?? null,
                    config,
                };
            });
            const result = await api<{ rules: StoredPricingCostRule[] }>({ rules: drafts }, endpoint);
            setRules(result.rules);
            setSaved(true);
        } catch (error) {
            onError(error instanceof Error ? error.message : '采购价保存失败');
        } finally {
            setSaving(false);
        }
    };
    return (
        <div className="space-y-3 rounded-lg border border-current/15 p-3">
            <h4 className="font-medium">
                {en ? 'Purchase and retail by group (CNY per image)' : '各分组采购价与主站售价（元/张）'}
            </h4>
            {uses.map((use) => {
                const key = use.model_id + '/' + use.tier;
                const group = view.tiers.find((tier) => tier.key === use.tier);
                return (
                    <div key={key} className="space-y-2">
                        <BillingGroupLabel name={group?.newapi_group ?? use.tier} description={group?.display_name} />
                        {IMAGE_RESOLUTIONS.map((resolution) => {
                            const base = pricingNumberFromInput(prices[resolution]);
                            const retail =
                                base === null || group?.ratio == null
                                    ? null
                                    : (base * group.ratio * view.units.base_fx) / imageFactor;
                            return (
                                <div key={resolution} className="grid grid-cols-[3rem_1fr_1fr] items-center gap-2">
                                    <span className="text-xs font-medium">{resolution}</span>
                                    <Field
                                        label={en ? 'Purchase price' : '采购价'}
                                        isDark={isDark}
                                        value={costs[key]?.[resolution] ?? ''}
                                        onChange={(value) => {
                                            setSaved(false);
                                            setCosts((previous) => ({
                                                ...previous,
                                                [key]: { ...previous[key], [resolution]: value },
                                            }));
                                        }}
                                    />
                                    <div className="text-xs">
                                        <p className="opacity-65">{en ? 'Retail' : '主站售价'}</p>
                                        <p>{money(retail)}</p>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                );
            })}
            <button
                type="button"
                className={buttonCls('plain', isDark)}
                disabled={!rules || saving}
                onClick={() => void persist()}
            >
                {en ? 'Save purchase prices' : '保存采购价'}
            </button>
            {saved && (
                <p role="status" className="text-xs text-emerald-600">
                    {en ? 'Saved' : '采购价已保存'}
                </p>
            )}
        </div>
    );
}

function ModelEditor({ model, view, en, isDark, onSaved, onError }: PanelProps & { model: SimpleUpstreamModel }) {
    const modality = model.used_by[0]?.modality ?? 'chat';
    const imageTiers = view.tiers.filter((tier) => model.used_by.some((use) => use.tier === tier.key));
    const imageFactor =
        imageTiers.length === 1 && imageTiers[0].ratio && view.units.base_fx > 0
            ? imageTiers[0].ratio * view.units.base_fx
            : 1;
    const retailInput = imageTiers.length === 1 && !!imageTiers[0].ratio && view.units.base_fx > 0;
    const [draft, setDraft] = useState<ModelDraft>(() => draftFrom(model.base, modality, imageFactor));
    const [preview, setPreview] = useState<{ base: BasePrice; data: SimplePreview } | null>(null);
    const [busy, setBusy] = useState(false);
    const muted = isDark ? 'text-slate-400' : 'text-slate-500';
    const set = (patch: Partial<ModelDraft>) => {
        setPreview(null);
        setDraft((previous) => ({ ...previous, ...patch }));
    };
    const setTier = (index: number, patch: Partial<TierDraft>) =>
        set({ tiers: draft.tiers.map((tier, i) => (i === index ? { ...tier, ...patch } : tier)) });
    const switchMode = (mode: BasePrice['mode']) => {
        if (mode === 'tiered' && draft.tiers.length === 0)
            return set({
                mode,
                tiers: [
                    {
                        max: '',
                        inclusive: false,
                        input: draft.input,
                        output: draft.output,
                        cache_read: draft.cache_read,
                        cache_write: draft.cache_write,
                        cache_write_1h: '',
                        cache_write_12h: '',
                        audio_input: '',
                    },
                ],
            });
        set({ mode });
    };
    const applyReference = (selection: PricingReferenceSelection) => {
        if (draft.mode === 'tiered')
            return set({
                tiers: draft.tiers.map((tier, index) =>
                    index === 0
                        ? {
                              ...tier,
                              input: text(selection.input),
                              output: text(selection.output),
                              cache_read: text(selection.cache_read),
                              cache_write: text(selection.cache_write),
                              cache_write_1h: text(selection.cache_write_1h ?? null),
                          }
                        : tier,
                ),
            });
        set({
            mode: 'token',
            input: text(selection.input),
            output: text(selection.output),
            cache_read: text(selection.cache_read),
            cache_write: text(selection.cache_write),
        });
    };
    const requestPreview = async () => {
        const base = baseFrom(draft, imageFactor);
        setBusy(true);
        onError('');
        try {
            const { preview: data } = await api<{ preview: SimplePreview }>({
                action: 'preview_model',
                model: model.name,
                base,
            });
            setPreview({ base, data });
        } catch (caught) {
            onError(caught instanceof Error ? caught.message : '预览失败。');
        } finally {
            setBusy(false);
        }
    };
    const confirm = async () => {
        if (!preview) return;
        setBusy(true);
        onError('');
        try {
            const { result } = await api<{ result: SaveResult }>({
                action: 'save_model',
                model: model.name,
                base: preview.base,
                expected_state: model.state,
            });
            setPreview(null);
            onSaved(result);
        } catch (caught) {
            onError(caught instanceof Error ? caught.message : '保存失败。');
        } finally {
            setBusy(false);
        }
    };
    const ratios = view.tiers.filter((tier) => model.used_by.some((use) => use.tier === tier.key));
    const modes: Array<[BasePrice['mode'], string, string]> = [
        ['token', '按 Token', 'Per token'],
        ['tiered', '阶梯(按输入长度)', 'Tiered by input length'],
        ['per_call', '按次', 'Per call'],
    ];
    if (modality === 'image') modes.push(['image_resolution', '图片分辨率（按张）', 'Image resolution (per image)']);

    return (
        <div className="space-y-3 text-sm">
            <div>
                <h3 className="text-base font-semibold">{model.name}</h3>
                <ModelUses model={model} tiers={ratios} en={en} muted={muted} />
                {model.error && <p className="mt-1 text-xs text-red-500">{model.error}</p>}
                {model.notes.map((note) => (
                    <p key={note} className="mt-1 text-xs text-amber-600">
                        ⚠ {note}
                    </p>
                ))}
            </div>
            <div className="flex flex-wrap gap-3">
                {modes.map(([mode, zh, english]) => (
                    <label key={mode} className="flex items-center gap-1 text-xs">
                        <input type="radio" checked={draft.mode === mode} onChange={() => switchMode(mode)} />
                        {en ? english : zh}
                    </label>
                ))}
            </div>
            {(draft.mode === 'token' || draft.mode === 'tiered') && (
                <PricingReferencePicker
                    modelSlug={model.name}
                    en={en}
                    isDark={isDark}
                    disabled={busy}
                    onApply={applyReference}
                />
            )}
            {draft.mode === 'per_call' && (
                <Field
                    label={en ? 'Price per call ($)' : '每次价格($)'}
                    value={draft.price}
                    onChange={(price) => set({ price })}
                    isDark={isDark}
                />
            )}
            {draft.mode === 'image_resolution' && (
                <div className="space-y-2">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                        {IMAGE_RESOLUTIONS.map((resolution) => (
                            <Field
                                key={resolution}
                                label={
                                    en
                                        ? `${resolution} ${retailInput ? 'retail CNY/image' : 'base $/image'}`
                                        : `${resolution} ${retailInput ? '主站售价(元/张)' : '基础价($/张)'}`
                                }
                                value={draft.imagePrices[resolution]}
                                onChange={(value) =>
                                    set({ imagePrices: { ...draft.imagePrices, [resolution]: value } })
                                }
                                isDark={isDark}
                            />
                        ))}
                    </div>
                    <p className={`text-xs ${muted}`}>
                        {en
                            ? 'Effective price is base price × group ratio × currency conversion. An explicit supported size is required.'
                            : '实付价 = 基础价 × 分组倍率 × 币种换算。调用时需明确指定支持的尺寸。'}
                    </p>
                    <ImagePurchasePrices
                        model={model}
                        view={view}
                        en={en}
                        isDark={isDark}
                        onSaved={onSaved}
                        onError={onError}
                        prices={draft.imagePrices}
                        imageFactor={imageFactor}
                    />
                </div>
            )}
            {draft.mode === 'token' && (
                <div className="flex flex-wrap gap-3">
                    <Field
                        label={en ? 'Input $/1M' : '输入 $/百万'}
                        value={draft.input}
                        onChange={(input) => set({ input })}
                        isDark={isDark}
                    />
                    <Field
                        label={en ? 'Output $/1M' : '输出 $/百万'}
                        value={draft.output}
                        onChange={(output) => set({ output })}
                        isDark={isDark}
                    />
                    <Field
                        label={en ? 'Cache read $/1M' : '缓存读 $/百万'}
                        value={draft.cache_read}
                        onChange={(cache_read) => set({ cache_read })}
                        isDark={isDark}
                        placeholder={en ? 'empty = none' : '留空=不单独计'}
                    />
                    <Field
                        label={en ? 'Cache write $/1M' : '缓存写 $/百万'}
                        value={draft.cache_write}
                        onChange={(cache_write) => set({ cache_write })}
                        isDark={isDark}
                        placeholder={en ? 'empty = none' : '留空=不单独计'}
                    />
                </div>
            )}
            {draft.mode === 'token' && model.locked_completion !== null && (
                <p className="text-xs text-amber-600">
                    {en
                        ? `new-api locks output at ${model.locked_completion}× input for this model.`
                        : `new-api 锁定该模型输出价 = 输入价 × ${model.locked_completion};其他比例请用阶梯形态。`}
                </p>
            )}
            {draft.mode === 'tiered' && (
                <div className="space-y-2">
                    {draft.tiers.map((tier, index) => {
                        const last = index === draft.tiers.length - 1;
                        return (
                            <div
                                key={index}
                                className={`rounded-lg border p-2 ${isDark ? 'border-slate-700' : 'border-slate-200'}`}
                            >
                                <div className="mb-2 flex items-center gap-2 text-xs">
                                    <span className="font-medium">
                                        {en ? `Tier ${index + 1}` : `第 ${index + 1} 档`}
                                    </span>
                                    {last ? (
                                        <span className={muted}>{en ? 'all longer inputs' : '更长的全部输入'}</span>
                                    ) : (
                                        <>
                                            <span className={muted}>{en ? 'input length' : '输入长度'}</span>
                                            <select
                                                aria-label="boundary"
                                                className={`rounded border px-1 py-0.5 ${isDark ? 'border-slate-600 bg-slate-900' : 'border-slate-300'}`}
                                                value={tier.inclusive ? 'le' : 'lt'}
                                                onChange={(event) =>
                                                    setTier(index, { inclusive: event.target.value === 'le' })
                                                }
                                            >
                                                <option value="lt">&lt;</option>
                                                <option value="le">≤</option>
                                            </select>
                                            <input
                                                aria-label="max input tokens"
                                                inputMode="numeric"
                                                className={inputCls(isDark)}
                                                value={tier.max}
                                                onChange={(event) => setTier(index, { max: event.target.value })}
                                            />
                                            <span className={muted}>tokens</span>
                                        </>
                                    )}
                                    {draft.tiers.length > 1 && (
                                        <button
                                            type="button"
                                            className="ml-auto text-red-500"
                                            onClick={() => set({ tiers: draft.tiers.filter((_, i) => i !== index) })}
                                        >
                                            {en ? 'Remove' : '删除'}
                                        </button>
                                    )}
                                </div>
                                <div className="flex flex-wrap gap-2">
                                    <Field
                                        label={en ? 'Input' : '输入'}
                                        value={tier.input}
                                        onChange={(input) => setTier(index, { input })}
                                        isDark={isDark}
                                    />
                                    <Field
                                        label={en ? 'Output' : '输出'}
                                        value={tier.output}
                                        onChange={(output) => setTier(index, { output })}
                                        isDark={isDark}
                                    />
                                    <Field
                                        label={en ? 'Cache read' : '缓存读'}
                                        value={tier.cache_read}
                                        onChange={(cache_read) => setTier(index, { cache_read })}
                                        isDark={isDark}
                                    />
                                    <Field
                                        label={en ? 'Cache write 5m' : '缓存写 5m'}
                                        value={tier.cache_write}
                                        onChange={(cache_write) => setTier(index, { cache_write })}
                                        isDark={isDark}
                                    />
                                    <Field
                                        label={en ? 'Cache write 1h' : '缓存写 1h'}
                                        value={tier.cache_write_1h}
                                        onChange={(cache_write_1h) => setTier(index, { cache_write_1h })}
                                        isDark={isDark}
                                    />
                                    <Field
                                        label={en ? 'Cache write 12h' : '缓存写 12h'}
                                        value={tier.cache_write_12h}
                                        onChange={(cache_write_12h) => setTier(index, { cache_write_12h })}
                                        isDark={isDark}
                                    />
                                    <Field
                                        label={en ? 'Audio input' : '音频输入'}
                                        value={tier.audio_input}
                                        onChange={(audio_input) => setTier(index, { audio_input })}
                                        isDark={isDark}
                                    />
                                </div>
                            </div>
                        );
                    })}
                    <p className={`text-xs ${muted}`}>
                        {en
                            ? 'All prices in $/1M. The full input length picks one tier for the whole request. Cache and audio fields must be filled in every tier or none.'
                            : '单位 $/百万。按完整输入长度选一档，整次请求用该档价格。缓存价和音频输入价须每档都填或都不填。'}
                    </p>
                    <button
                        type="button"
                        className={buttonCls('plain', isDark)}
                        disabled={draft.tiers.length >= 8}
                        onClick={() => {
                            const last = draft.tiers[draft.tiers.length - 1];
                            set({ tiers: [...draft.tiers, { ...last, max: '' }] });
                        }}
                    >
                        {en ? 'Add tier' : '添加一档'}
                    </button>
                </div>
            )}
            {ratios.length > 0 && (
                <div className="text-xs">
                    <p className={muted}>{en ? 'Tier ratios' : '所在档次倍率'}</p>
                    <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                        {ratios.map((tier) => (
                            <li key={tier.key} className="flex min-w-0 items-start gap-2 wrap-anywhere">
                                <BillingGroupLabel name={tier.newapi_group} description={tier.display_name} />
                                <span className="whitespace-nowrap">×{tier.ratio ?? '?'}</span>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            <button
                type="button"
                className={buttonCls('plain', isDark)}
                disabled={busy}
                onClick={() => void requestPreview()}
            >
                {en ? 'Preview' : '预览'}
            </button>
            {preview && (
                <PreviewBox
                    preview={preview.data}
                    tiers={view.tiers}
                    en={en}
                    isDark={isDark}
                    busy={busy}
                    onConfirm={() => void confirm()}
                    onCancel={() => setPreview(null)}
                />
            )}
        </div>
    );
}

// ── Video-token quote (官方价 × 折扣) ──

/** Official ¥/1M per cell, plus the buy and sell discount, as typed. */
interface VideoQuoteDraft {
    official: Record<string, string>;
    buy: string;
    sell: string;
}

function videoDraftFrom(quote: SimpleVideoQuote, model: string): VideoQuoteDraft {
    const stored = quote.rule?.quote ?? null;
    const source: VideoQuoteInput['official'] = stored?.official ?? quote.prefill ?? [];
    const prices = new Map(source.map((cell) => [videoTokenKey(cell), cell.price] as const));
    return {
        official: Object.fromEntries(
            videoTokenCombosForModel(model).map((combo) => {
                const price = prices.get(videoTokenKey(combo));
                return [videoTokenKey(combo), price === undefined ? '' : text(price)];
            }),
        ),
        buy: stored ? text(stored.buy_discount) : '',
        sell: stored ? text(stored.sell_discount) : '',
    };
}

/** The draft as the server expects it, or null while a field is still empty or invalid. */
function videoQuoteFromDraft(
    draft: VideoQuoteDraft,
    combos: ReturnType<typeof videoTokenCombosForModel>,
): VideoQuoteInput | null {
    const official = combos.map((combo) => ({
        ...combo,
        price: pricingNumberFromInput(draft.official[videoTokenKey(combo)] ?? ''),
    }));
    const buy = pricingNumberFromInput(draft.buy);
    const sell = pricingNumberFromInput(draft.sell);
    if (official.some((cell) => cell.price === null) || sell === null) return null;
    if (draft.buy.trim() && buy === null) return null;
    return {
        official: official as VideoQuoteInput['official'],
        buy_discount: buy,
        sell_discount: sell,
    };
}

function VideoQuoteEditor({ model, view, en, isDark, onSaved, onError }: PanelProps & { model: SimpleUpstreamModel }) {
    const quote = model.video_quote!;
    const combos = videoTokenCombosForModel(model.name);
    const [draft, setDraft] = useState<VideoQuoteDraft>(() => videoDraftFrom(quote, model.name));
    const [preview, setPreview] = useState<{ input: VideoQuoteInput; data: SimpleVideoQuotePreview } | null>(null);
    const [busy, setBusy] = useState(false);
    const muted = isDark ? 'text-slate-400' : 'text-slate-500';
    const ratio = quote.group_ratio;
    const live = useMemo(
        () =>
            new Map(
                (model.base?.mode === 'video_token' ? model.base.cells : []).map((cell) => [
                    videoTokenKey(cell),
                    cell.price,
                ]),
            ),
        [model.base],
    );
    const input = videoQuoteFromDraft(draft, combos);
    // Local echo of the server's arithmetic so the table reacts while typing; the
    // server recomputes it and only its numbers are ever saved.
    const local = useMemo(() => {
        if (!input || ratio === null) return { cells: null, error: '' };
        try {
            return { cells: computeVideoQuote(input, view.units.base_fx, ratio, model.name), error: '' };
        } catch (caught) {
            return { cells: null, error: caught instanceof Error ? caught.message : '报价无法计算。' };
        }
    }, [input, ratio, view.units.base_fx, model.name]);
    const cells: Array<VideoQuoteCell | null> = preview ? preview.data.cells : (local.cells ?? combos.map(() => null));

    const set = (patch: Partial<VideoQuoteDraft>) => {
        setPreview(null);
        setDraft((previous) => ({ ...previous, ...patch }));
    };
    const setPrice = (key: string, value: string) => set({ official: { ...draft.official, [key]: value } });
    const requestPreview = async () => {
        if (!input) return;
        setBusy(true);
        onError('');
        try {
            const { preview: data } = await api<{ preview: SimpleVideoQuotePreview }>({
                action: 'preview_video_quote',
                model: model.name,
                ...input,
            });
            setPreview({ input, data });
        } catch (caught) {
            onError(caught instanceof Error ? caught.message : '预览失败。');
        } finally {
            setBusy(false);
        }
    };
    const confirm = async () => {
        if (!preview) return;
        setBusy(true);
        onError('');
        try {
            const { result } = await api<{ result: SaveResult }>({
                action: 'save_video_quote',
                model: model.name,
                ...preview.input,
                expected_state: model.state,
                expected_revision: quote.rule?.revision ?? null,
            });
            setPreview(null);
            onSaved(result);
        } catch (caught) {
            onError(caught instanceof Error ? caught.message : '保存失败。');
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="space-y-3 text-sm">
            <div>
                <h3 className="text-base font-semibold">{model.name}</h3>
                <ModelUses model={model} tiers={view.tiers} en={en} muted={muted} />
                <BillingGroupLabel name={quote.newapi_group} description={quote.tier_name} className="mt-1" />
                <p className={`mt-1 text-xs ${muted}`}>
                    {en
                        ? `Video billed per 1M upstream tokens. Group ratio ${ratio ?? '?'}.`
                        : `视频按每百万上游 token 计费，分组倍率 ${ratio ?? '?'}。`}
                </p>
                {model.error && <p className="mt-1 text-xs text-red-500">{model.error}</p>}
                {quote.notes.map((note) => (
                    <p key={note} className="mt-1 text-xs text-amber-600">
                        ⚠ {note}
                    </p>
                ))}
                {quote.drift && (
                    <p className="mt-1 text-xs text-amber-600">
                        ⚠{' '}
                        {en
                            ? 'new-api no longer bills what this stored quote produces; someone changed the formula there. Save again to realign.'
                            : 'new-api 现在的计费系数与这份已保存报价算出来的不一致(有人直接在 new-api 改过)。重新保存可对齐。'}
                    </p>
                )}
                {quote.rule?.quote === null && (
                    <p className="mt-1 text-xs text-amber-600">
                        ⚠{' '}
                        {en ? 'Stored cost data is not a video-token quote.' : '已保存的成本资料不是视频 token 报价。'}
                    </p>
                )}
                {!quote.rule?.quote && !quote.prefill && (
                    <p className="mt-1 text-xs text-amber-600" role="note">
                        ⚠{' '}
                        {en
                            ? `No rate is auto-filled because the repository table is a manual snapshot, not a live official feed. Verify the current upstream pricing and enter all ${combos.length} rates before saving.`
                            : `未自动填入费率：仓库中的 Seedance 价格表是人工维护的历史快照，不是官方实时同步。请先核对当前上游价格，再填写全部 ${combos.length} 档后保存。`}
                    </p>
                )}
            </div>

            <div className="flex flex-wrap gap-3">
                <Field
                    label={
                        en ? 'Buy discount (optional; 0.7 = 70% of official)' : '进货折扣（可留空；0.7 = 官方价 7 折）'
                    }
                    value={draft.buy}
                    onChange={(buy) => set({ buy })}
                    isDark={isDark}
                />
                <Field
                    label={en ? 'Sell discount' : '售卖折扣'}
                    value={draft.sell}
                    onChange={(sell) => set({ sell })}
                    isDark={isDark}
                />
            </div>

            <table className="w-full text-xs">
                <thead className={muted}>
                    <tr>
                        <th className="py-1 text-left">{en ? 'Resolution' : '分辨率'}</th>
                        <th className="py-1 text-left">{en ? 'Reference video' : '参考视频'}</th>
                        <th className="py-1 text-right">{en ? 'Official ¥/1M' : '官方价 ¥/百万'}</th>
                        <th className="py-1 text-right">{en ? 'Cost' : '成本'}</th>
                        <th className="py-1 text-right">{en ? 'Coefficient' : '计费系数'}</th>
                        <th className="py-1 text-right">{en ? 'Customer pays' : '客户实付'}</th>
                        <th className="py-1 text-right">{en ? 'Margin' : '毛利'}</th>
                    </tr>
                </thead>
                <tbody>
                    {combos.map((combo, index) => {
                        const key = videoTokenKey(combo);
                        const cell = cells[index];
                        const current = live.get(key);
                        return (
                            <tr
                                key={key}
                                className={isDark ? 'border-t border-slate-700' : 'border-t border-slate-200'}
                            >
                                <td className="py-1">{combo.resolution}</td>
                                <td className="py-1">{videoTokenInputLabel(combo.video_input, en)}</td>
                                <td className="py-1 text-right">
                                    <input
                                        aria-label={`official ${key}`}
                                        className={`w-24 rounded border px-2 py-1 text-right text-xs ${isDark ? 'border-slate-600 bg-slate-900 text-slate-100' : 'border-slate-300 bg-white'}`}
                                        value={draft.official[key] ?? ''}
                                        onChange={(event) => setPrice(key, event.target.value)}
                                    />
                                </td>
                                <td className="py-1 text-right">
                                    {cell ? (cell.cost === null ? (en ? 'Unknown' : '未知') : money(cell.cost)) : '—'}
                                </td>
                                <td className="py-1 text-right">
                                    {cell ? (
                                        <span className={current === cell.coefficient ? muted : 'font-medium'}>
                                            {cell.coefficient}
                                            {current !== undefined && current !== cell.coefficient && (
                                                <span className={muted}> ←{current}</span>
                                            )}
                                        </span>
                                    ) : (
                                        '—'
                                    )}
                                </td>
                                <td className="py-1 text-right">{cell ? money(cell.actual) : '—'}</td>
                                <td className="py-1 text-right">
                                    {cell
                                        ? cell.margin === null
                                            ? en
                                                ? 'Unknown'
                                                : '未知'
                                            : percent(cell.margin)
                                        : '—'}
                                </td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>

            <p className={`text-xs ${muted}`}>
                {en
                    ? 'Official prices are ¥ per 1M upstream tokens. Coefficient = official × sell discount ÷ (fx × tier ratio), rounded up to two decimals, so the customer price is never below target.'
                    : '官方价按「元 / 百万上游 token」填写。计费系数 = 官方价 × 售卖折扣 ÷ (换算比例 × 档次倍率)，两位小数向上取整，客户实付不会低于目标价。'}
            </p>
            {ratio === null && (
                <p className="text-xs text-red-500">
                    {en
                        ? `new-api group "${quote.newapi_group}" has no group ratio; set it on the Tiers tab first.`
                        : `new-api 分组「${quote.newapi_group}」没有分组倍率，请先在「档次」页设置。`}
                </p>
            )}
            {local.error && <p className="text-xs text-red-500">{local.error}</p>}
            {quote.sale_rules_managed && (
                <p className="text-xs text-amber-600">
                    ⚠{' '}
                    {en
                        ? 'This tier is managed by sale rules; saving here is refused until it is released.'
                        : '该档次已被售卖规则纳管，纳管期间这里不能保存。'}
                </p>
            )}
            {quote.customer_overrides > 0 && (
                <p className={`text-xs ${muted}`}>
                    {en
                        ? `${quote.customer_overrides} customer(s) on this tier have their own ratio; their price differs.`
                        : `该档次有 ${quote.customer_overrides} 位客户使用专属倍率，他们的实付价与上表不同。`}
                </p>
            )}

            <button
                type="button"
                className={buttonCls('plain', isDark)}
                disabled={busy || !input || ratio === null || !!local.error}
                onClick={() => void requestPreview()}
            >
                {en ? 'Preview' : '预览'}
            </button>
            {preview && (
                <div
                    className={`mt-3 rounded-lg border p-3 text-sm ${isDark ? 'border-amber-700 bg-amber-950/20' : 'border-amber-200 bg-amber-50'}`}
                >
                    {preview.data.unchanged ? (
                        <p>{en ? 'new-api already bills these coefficients.' : 'new-api 已经是这些系数，无需写入。'}</p>
                    ) : (
                        <p className="font-medium">
                            {en
                                ? `${preview.data.cells.filter((cell) => cell.current_coefficient !== cell.coefficient).length} of ${combos.length} coefficient(s) will change.`
                                : `${combos.length} 档中有 ${preview.data.cells.filter((cell) => cell.current_coefficient !== cell.coefficient).length} 档的计费系数会变。`}
                        </p>
                    )}
                    {preview.data.warnings.map((warning) => (
                        <p key={warning} className="mt-1 text-amber-600">
                            ⚠ {warning}
                        </p>
                    ))}
                    <div className="mt-3 flex gap-2">
                        <button
                            type="button"
                            className={buttonCls('primary', isDark)}
                            disabled={busy}
                            onClick={() => void confirm()}
                        >
                            {busy ? (en ? 'Saving…' : '保存中…') : en ? 'Confirm and save' : '确认保存'}
                        </button>
                        <button
                            type="button"
                            className={buttonCls('plain', isDark)}
                            disabled={busy}
                            onClick={() => setPreview(null)}
                        >
                            {en ? 'Cancel' : '取消'}
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}

// ── Overview ──

function OverviewPanel({ view, en, isDark, onSaved, onError }: PanelProps) {
    const [busy, setBusy] = useState<'sync' | 'check' | null>(null);
    const [runtime, setRuntime] = useState<{ models: RuntimeCheck[]; groups: RuntimeCheck[] } | null>(null);
    const muted = isDark ? 'text-slate-400' : 'text-slate-500';
    const stale = view.models
        .flatMap((model) => model.cells)
        .filter((cell) => !cell.pending && (cell.status === 'mismatch' || cell.status === 'missing')).length;
    const names = view.upstream_models.filter((model) => model.base).map((model) => model.name);

    const resync = async () => {
        setBusy('sync');
        onError('');
        try {
            const { result } = await api<{ result: SaveResult }>({ action: 'resync_catalog' });
            onSaved(result);
        } catch (caught) {
            onError(caught instanceof Error ? caught.message : '同步失败。');
        } finally {
            setBusy(null);
        }
    };
    const checkRuntime = async () => {
        setBusy('check');
        setRuntime(null);
        onError('');
        try {
            const results: { models: RuntimeCheck[]; groups: RuntimeCheck[] } = { models: [], groups: [] };
            for (let i = 0; i < names.length; i += 30) {
                const { check } = await api<{ check: typeof results }>({
                    action: 'verify_runtime',
                    models: names.slice(i, i + 30),
                });
                results.models.push(...check.models);
                if (!results.groups.length) results.groups = check.groups;
            }
            setRuntime(results);
        } catch (caught) {
            onError(caught instanceof Error ? caught.message : '核对失败。');
        } finally {
            setBusy(null);
        }
    };
    const runtimeIssues = runtime ? [...runtime.groups, ...runtime.models].filter((row) => !row.ok) : [];
    const tool = `inline-flex min-h-10 cursor-pointer items-center justify-center gap-1.5 rounded-lg border px-3 text-sm disabled:cursor-default disabled:opacity-60 ${isDark ? 'border-slate-600 hover:bg-slate-800' : 'border-slate-200 hover:bg-slate-50'}`;

    return (
        <PricingOverviewTable
            view={view}
            en={en}
            isDark={isDark}
            actions={
                <>
                    {stale > 0 && (
                        <button
                            type="button"
                            className={tool}
                            disabled={busy !== null}
                            onClick={() => void resync()}
                            title={
                                en
                                    ? 'Update the displayed catalog across all groups'
                                    : '按 new-api 更新所有分组的目录展示价'
                            }
                        >
                            <RefreshCw size={15} aria-hidden className={busy === 'sync' ? 'animate-spin' : ''} />
                            {en ? `Sync all (${stale})` : `同步全部目录价 (${stale})`}
                        </button>
                    )}
                    <button
                        type="button"
                        className={tool}
                        disabled={busy !== null || !names.length}
                        onClick={() => void checkRuntime()}
                    >
                        {busy === 'check' ? (
                            <LoaderCircle size={16} aria-hidden className="animate-spin" />
                        ) : (
                            <ListChecks size={16} aria-hidden />
                        )}
                        {en ? 'Check runtime' : '核对运行时'}
                    </button>
                </>
            }
        >
            {runtime && (
                <div
                    role="status"
                    className={`rounded-lg border p-3 text-xs ${runtimeIssues.length ? 'border-amber-300' : 'border-emerald-300'}`}
                >
                    {runtimeIssues.length === 0
                        ? en
                            ? `Checked ${runtime.models.length} model base prices and ${runtime.groups.length} group ratios. No differences found.`
                            : `核对了 ${runtime.models.length} 个模型基础价和 ${runtime.groups.length} 个分组倍率，未发现差异。`
                        : runtimeIssues.map((row) => (
                              <p key={row.name}>
                                  {row.name}:{row.diffs.join(' ')}
                              </p>
                          ))}
                    {runtimeIssues.length > 0 && (
                        <p className={`mt-1 ${muted}`}>
                            {en
                                ? 'new-api may cache pricing for about a minute; recheck shortly.'
                                : 'new-api 价格页约有 1 分钟缓存，刚保存的请稍后再核对。'}
                        </p>
                    )}
                </div>
            )}
        </PricingOverviewTable>
    );
}

// ── Bill check ──

const LINE_LABEL: Record<BillLine['key'], [string, string]> = {
    input: ['输入', 'Input'],
    output: ['输出', 'Output'],
    cache_read: ['缓存读', 'Cache read'],
    cache_write: ['缓存写', 'Cache write'],
    cache_write_1h: ['缓存写 1h', 'Cache write 1h'],
    cache_write_12h: ['缓存写 12h', 'Cache write 12h'],
    audio_input: ['音频输入', 'Audio input'],
    per_call: ['按次', 'Per call'],
};

interface UsageDraft {
    image_resolution: string;
    image_count: string;
    prompt: string;
    completion: string;
    cache_read: string;
    cache_write: string;
    cache_write_1h: string;
    cache_write_12h: string;
    audio_input: string;
}

const EMPTY_USAGE: UsageDraft = {
    image_resolution: '',
    image_count: '1',
    prompt: '',
    completion: '',
    cache_read: '',
    cache_write: '',
    cache_write_1h: '',
    cache_write_12h: '',
    audio_input: '',
};

function count(raw: string): number {
    const value = Number(raw.trim() || 0);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function Verdict({ ok, en }: { ok: boolean; en: boolean }) {
    return ok ? (
        <span className="font-medium text-emerald-600">✓ {en ? 'matches' : '对得上'}</span>
    ) : (
        <span className="font-medium text-red-500">✗ {en ? 'does not match' : '对不上'}</span>
    );
}

function BillCheckPanel({ view, en, isDark, onError }: PanelProps) {
    const [tierKey, setTierKey] = useState(view.tiers[0]?.key ?? '');
    const [modelName, setModelName] = useState('');
    const [usage, setUsage] = useState<UsageDraft>(EMPTY_USAGE);
    const [anthropic, setAnthropic] = useState(false);
    const [customerActual, setCustomerActual] = useState('');
    const [upstreamActual, setUpstreamActual] = useState('');
    const [requestId, setRequestId] = useState('');
    const [lookup, setLookup] = useState<LoggedBillLookup | null>(null);
    const [busy, setBusy] = useState(false);
    const muted = isDark ? 'text-slate-400' : 'text-slate-500';
    const units = view.units;

    const tier = view.tiers.find((row) => row.key === tierKey) ?? null;
    const models = view.upstream_models.filter((model) => model.used_by.some((use) => use.tier === tierKey));
    const model = view.upstream_models.find((row) => row.name === modelName) ?? null;
    const setField = (key: keyof UsageDraft, value: string) => setUsage((previous) => ({ ...previous, [key]: value }));
    const logCny = (quota: number) => (quota / units.quota_per_usd) * units.base_fx;

    const loadLog = async () => {
        setBusy(true);
        onError('');
        try {
            const { lookup: found } = await api<{ lookup: LoggedBillLookup }>({
                action: 'lookup_log',
                request_id: requestId.trim(),
            });
            const { log } = found;
            setLookup(found);
            if (found.tier) setTierKey(found.tier);
            const match =
                view.upstream_models.find((row) => row.name === log.model) ??
                view.upstream_models.find((row) => row.used_by.some((use) => use.slug === log.model));
            setModelName(match?.name ?? '');
            setUsage({
                image_resolution: log.usage.image_resolution ?? '',
                image_count: log.usage.image_count === undefined ? '' : String(log.usage.image_count),
                prompt: String(log.usage.prompt),
                completion: String(log.usage.completion),
                cache_read: String(log.usage.cache_read),
                cache_write: String(log.usage.cache_write),
                cache_write_1h: String(log.usage.cache_write_1h),
                cache_write_12h: String(log.usage.cache_write_12h ?? 0),
                audio_input: String(log.usage.audio_input),
            });
            setAnthropic(log.usage.anthropic);
            setCustomerActual(pricingNumberInput(Number(logCny(log.quota).toFixed(6))));
        } catch (caught) {
            setLookup(null);
            onError(caught instanceof Error ? caught.message : '查询失败。');
        } finally {
            setBusy(false);
        }
    };

    // Video-token models are billed from task usage (resolution, reference video), not token
    // counts, so this token-usage estimator cannot reproduce their charge.
    const base = model?.base_by_tier?.[tierKey] ?? model?.base;
    const perCall = base?.mode === 'per_call' || base?.mode === 'image_resolution';
    const perImage = base?.mode === 'image_resolution' || (base?.mode === 'per_call' && base.unit === 'image');
    const quantityLabel = perImage ? ['张数', 'Images'] : perCall ? ['次数', 'Calls'] : ['tokens', 'tokens'];
    const priceLabel = perImage ? ['$/张', '$ per image'] : perCall ? ['$/次', '$ per call'] : ['$/百万', '$ per 1M'];
    const billBase =
        base?.mode === 'image_resolution'
            ? imageBillBase(base, usage.image_resolution)
            : base?.mode === 'video_token'
              ? null
              : base;
    const estimate =
        billBase && tier?.ratio && (!perImage || count(usage.image_count) > 0)
            ? estimateBill(
                  billBase,
                  {
                      image_count: count(usage.image_count),
                      prompt: count(usage.prompt),
                      completion: count(usage.completion),
                      cache_read: count(usage.cache_read),
                      cache_write: count(usage.cache_write),
                      cache_write_1h: count(usage.cache_write_1h),
                      cache_write_12h: count(usage.cache_write_12h),
                      audio_input: count(usage.audio_input),
                      anthropic,
                  },
                  tier.ratio,
                  perImage ? null : tier.purchase_rate,
                  { base_fx: units.base_fx, quota_per_usd: units.quota_per_usd },
              )
            : null;
    const customerTyped = pricingNumberFromInput(customerActual);
    const upstreamTyped = pricingNumberFromInput(upstreamActual);
    // A value loaded from the log is compared quota-exact; a hand-typed ¥ within 0.5%.
    const fromLog =
        lookup !== null && customerActual === pricingNumberInput(Number(logCny(lookup.log.quota).toFixed(6)));
    const customerOk =
        estimate && customerTyped !== null
            ? fromLog
                ? quotaMatches(estimate.quota, lookup!.log.quota)
                : cnyMatches(estimate.customer_cny, customerTyped, 0.005)
            : null;
    const upstreamOk =
        estimate?.upstream_cny != null && upstreamTyped !== null
            ? cnyMatches(estimate.upstream_cny, upstreamTyped)
            : null;
    const recorded = lookup?.log.recorded ?? null;
    const recordedRatio = recorded ? (recorded.user_group_ratio ?? recorded.group_ratio) : null;
    const hints: string[] = [];
    if (lookup && customerOk === false && tier?.ratio && recordedRatio !== null && recordedRatio !== tier.ratio)
        hints.push(
            recorded?.user_group_ratio
                ? en
                    ? `This customer has a custom ratio ${recorded.user_group_ratio}; the tier sell rate is ${tier.ratio}.`
                    : `这位客户有专属倍率 ${recorded.user_group_ratio}(档次售价率 ${tier.ratio}),按专属倍率应扣 ¥${Number(((estimate!.customer_cny * recordedRatio) / tier.ratio).toFixed(6))}。`
                : en
                  ? `new-api billed with ratio ${recordedRatio} at the time; the sell rate is now ${tier.ratio}.`
                  : `这条日志当时按倍率 ${recordedRatio} 扣费，当前售价率是 ${tier.ratio}(可能是之后改过价)。`,
        );
    if (lookup && customerOk === false && recorded && model?.base?.mode === 'token' && recorded.model_ratio !== null)
        if (Math.abs(recorded.model_ratio * units.ratio_unit - model.base.input) > 1e-9)
            hints.push(
                en
                    ? `The log recorded input $${recorded.model_ratio * units.ratio_unit}/1M; the base price is now $${model.base.input}.`
                    : `日志记录的输入价是 $${Number((recorded.model_ratio * units.ratio_unit).toFixed(6))}/百万，当前基础价 $${model.base.input}(之后改过价?)。`,
            );
    if (lookup && !lookup.tier)
        hints.push(
            en
                ? `new-api group "${lookup.log.group}" is not an enabled tier; pick the tier by hand.`
                : `日志的 new-api 分组「${lookup.log.group}」不是启用中的档次，请手动选择档次。`,
        );
    if (lookup && !modelName)
        hints.push(
            en
                ? `Model "${lookup.log.model}" is not in the catalog; pick it by hand.`
                : `日志模型「${lookup.log.model}」不在目录映射里，请手动选择模型。`,
        );
    if (model?.base?.mode === 'video_token')
        hints.push(
            en
                ? 'This model is billed per task (resolution and reference video), so it cannot be checked here. Compare the quote on the Models tab instead.'
                : '该模型按任务参数(分辨率、是否有参考视频)计费，这里的 token 用量算不出它的扣费;请在「模型」页用报价表核对。',
        );

    const selectCls = `rounded border px-2 py-1 text-sm ${isDark ? 'border-slate-600 bg-slate-900 text-slate-100' : 'border-slate-300 bg-white'}`;

    return (
        <div className="space-y-4 text-sm">
            <p className={`text-xs ${muted}`}>
                {en
                    ? 'Recompute one request the way new-api bills it, then compare with what was actually charged (customer) and what the upstream charged us.'
                    : '按 new-api 的扣费规则重算一次请求：客户侧 = 基础价 × 售价率，对比 new-api 实扣；上游侧 = 基础价 × 进货率，对比上游后台实扣。'}
            </p>
            <div className="flex flex-wrap items-end gap-2">
                <label className="flex flex-col gap-1 text-xs">
                    <span>{en ? 'Load from a new-api log (optional)' : '从 new-api 日志带出(可选)'}</span>
                    <input
                        aria-label="request_id"
                        className={`w-72 ${inputCls(isDark)}`}
                        placeholder="request_id"
                        value={requestId}
                        onChange={(event) => setRequestId(event.target.value)}
                    />
                </label>
                <button
                    type="button"
                    className={buttonCls('plain', isDark)}
                    disabled={busy || !requestId.trim()}
                    onClick={() => void loadLog()}
                >
                    {busy ? (en ? 'Loading…' : '查询中…') : en ? 'Load' : '带出'}
                </button>
                {lookup && (
                    <span className={`text-xs ${muted}`}>
                        {new Date(lookup.log.created_at * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}{' '}
                        · {lookup.log.model} · {lookup.log.group} · {en ? 'channel' : '渠道'} {lookup.log.channel}
                    </span>
                )}
            </div>
            <div className="flex flex-wrap items-end gap-3">
                <label className="flex flex-col gap-1 text-xs">
                    <span>{en ? 'Tier' : '档次'}</span>
                    <BillingGroupSelect
                        dark={isDark}
                        ariaLabel="tier"
                        className={selectCls}
                        value={tierKey}
                        onValueChange={(value) => {
                            setTierKey(value);
                            setModelName('');
                        }}
                        options={view.tiers.map((row) => ({
                            value: row.key,
                            name: row.newapi_group,
                            description: row.display_name,
                        }))}
                    />
                </label>
                <label className="flex flex-col gap-1 text-xs">
                    <span>{en ? 'Model' : '模型'}</span>
                    <select
                        aria-label="model"
                        className={selectCls}
                        value={modelName}
                        onChange={(event) => setModelName(event.target.value)}
                    >
                        <option value="">{en ? 'Select…' : '请选择…'}</option>
                        {(models.some((row) => row.name === modelName) || !model ? models : [model, ...models]).map(
                            (row) => (
                                <option key={row.name} value={row.name}>
                                    {row.used_by[0]?.display_name ?? row.name}({row.name})
                                </option>
                            ),
                        )}
                    </select>
                </label>
                {model && (
                    <span className={`pb-1 text-xs ${muted}`}>
                        {en ? 'Base price' : '基础价'} {baseSummary(base ?? null, en, model.name)}
                    </span>
                )}
            </div>
            {base?.mode === 'image_resolution' && (
                <label className="flex flex-col gap-1 text-xs">
                    <span>{en ? 'Billed resolution' : '计费分辨率'}</span>
                    <select
                        className={selectCls}
                        value={usage.image_resolution}
                        onChange={(event) => setField('image_resolution', event.target.value)}
                    >
                        <option value="">{en ? 'Select…' : '请选择…'}</option>
                        {base.cells.map(({ resolution }) => (
                            <option key={resolution} value={resolution}>
                                {resolution}
                            </option>
                        ))}
                    </select>
                </label>
            )}
            {perImage && (
                <Field
                    label={en ? 'Images returned' : '实际出图张数'}
                    value={usage.image_count}
                    onChange={(value) => setField('image_count', value)}
                    isDark={isDark}
                />
            )}
            {!perCall && (
                <div className="flex flex-wrap items-end gap-3">
                    <Field
                        label={en ? 'Input tokens' : '输入 tokens'}
                        value={usage.prompt}
                        onChange={(value) => setField('prompt', value)}
                        isDark={isDark}
                    />
                    <Field
                        label={en ? 'Output tokens' : '输出 tokens'}
                        value={usage.completion}
                        onChange={(value) => setField('completion', value)}
                        isDark={isDark}
                    />
                    <Field
                        label={en ? 'Cache read' : '缓存读'}
                        value={usage.cache_read}
                        onChange={(value) => setField('cache_read', value)}
                        isDark={isDark}
                    />
                    <Field
                        label={en ? 'Cache write' : '缓存写'}
                        value={usage.cache_write}
                        onChange={(value) => setField('cache_write', value)}
                        isDark={isDark}
                    />
                    <Field
                        label={en ? 'Cache write 1h' : '缓存写 1h'}
                        value={usage.cache_write_1h}
                        onChange={(value) => setField('cache_write_1h', value)}
                        isDark={isDark}
                    />
                    <Field
                        label={en ? 'Cache write 12h' : '缓存写 12h'}
                        value={usage.cache_write_12h}
                        onChange={(value) => setField('cache_write_12h', value)}
                        isDark={isDark}
                    />
                    <Field
                        label={en ? 'Audio input' : '音频输入'}
                        value={usage.audio_input}
                        onChange={(value) => setField('audio_input', value)}
                        isDark={isDark}
                    />
                    <label className="flex items-center gap-1 pb-1 text-xs">
                        <input
                            type="checkbox"
                            checked={anthropic}
                            onChange={(event) => setAnthropic(event.target.checked)}
                        />
                        {en ? 'Claude format' : 'Claude 格式'}
                    </label>
                </div>
            )}
            {!perCall && (
                <p className={`text-xs ${muted}`}>
                    {en
                        ? 'Claude format: input excludes cache tokens. OpenAI format: input includes separately priced cache/audio tokens and new-api subtracts them. Loading a log sets this for you.'
                        : 'Claude 格式：输入 tokens 不含缓存；OpenAI 格式：输入 tokens 包含单独计价的缓存和音频，new-api 会先扣除再计价。从日志带出时自动判断。'}
                </p>
            )}
            <div className="flex flex-wrap items-end gap-3">
                <Field
                    label={en ? 'Customer charged ¥ (new-api)' : '客户实扣 ¥(new-api)'}
                    value={customerActual}
                    onChange={setCustomerActual}
                    isDark={isDark}
                />
                <Field
                    label={en ? 'Upstream charged ¥' : '上游实扣 ¥'}
                    value={upstreamActual}
                    onChange={setUpstreamActual}
                    isDark={isDark}
                />
            </div>
            {!model ? null : !base ? (
                <p className="text-amber-600">
                    {en ? 'This model is unpriced in new-api.' : '该模型在 new-api 未定价。'}
                </p>
            ) : !tier?.ratio ? (
                <p className="text-amber-600">{en ? 'This tier has no sell rate.' : '该档次没有售价率。'}</p>
            ) : (
                estimate && (
                    <div
                        className={`space-y-3 rounded-lg border p-3 ${isDark ? 'border-slate-600' : 'border-slate-200'}`}
                    >
                        <table className="w-full text-xs">
                            <thead className={muted}>
                                <tr>
                                    <th className="py-1 text-left">{en ? 'Item' : '项目'}</th>
                                    <th className="py-1 text-right">{quantityLabel[en ? 1 : 0]}</th>
                                    <th className="py-1 text-right">{priceLabel[en ? 1 : 0]}</th>
                                    <th className="py-1 text-right">{en ? 'Official $' : '官方价 $'}</th>
                                </tr>
                            </thead>
                            <tbody>
                                {estimate.lines.map((row) => (
                                    <tr key={row.key}>
                                        <td className="py-1">
                                            {perImage ? (en ? 'Per image' : '按张') : LINE_LABEL[row.key][en ? 1 : 0]}
                                        </td>
                                        <td className="py-1 text-right">{row.tokens.toLocaleString('en-US')}</td>
                                        <td className="py-1 text-right">{Number(row.price.toFixed(6))}</td>
                                        <td className="py-1 text-right">{Number(row.usd.toFixed(8))}</td>
                                    </tr>
                                ))}
                                <tr className="font-medium">
                                    <td className="py-1">
                                        {en ? 'Total' : '合计'}
                                        {estimate.tier !== null &&
                                            (en ? ` (tier ${estimate.tier + 1})` : `(第 ${estimate.tier + 1} 档)`)}
                                    </td>
                                    <td />
                                    <td />
                                    <td className="py-1 text-right">${Number(estimate.official_usd.toFixed(8))}</td>
                                </tr>
                            </tbody>
                        </table>
                        <div className="grid gap-3 sm:grid-cols-2">
                            <div>
                                <p className="font-medium">
                                    {en ? 'Customer' : '客户侧'}
                                    <span className={`ml-1 text-xs font-normal ${muted}`}>
                                        × {en ? 'sell rate' : '售价率'} {tier.ratio}
                                    </span>
                                </p>
                                <p>
                                    {en ? 'Should charge' : '应扣'} ¥{Number(estimate.customer_cny.toFixed(6))}
                                    <span className={`ml-1 text-xs ${muted}`}>
                                        ({estimate.quota.toLocaleString('en-US')} quota)
                                    </span>
                                </p>
                                {customerOk !== null && (
                                    <p>
                                        {en ? 'Charged' : '实扣'} ¥{customerTyped}
                                        {fromLog && (
                                            <span className={`ml-1 text-xs ${muted}`}>
                                                ({lookup!.log.quota.toLocaleString('en-US')} quota)
                                            </span>
                                        )}{' '}
                                        <Verdict ok={customerOk} en={en} />
                                    </p>
                                )}
                            </div>
                            <div>
                                <p className="font-medium">
                                    {en ? 'Upstream' : '上游侧'}
                                    {!perImage && (
                                        <span className={`ml-1 text-xs font-normal ${muted}`}>
                                            × {en ? 'buy rate' : '进货率'} {tier.purchase_rate ?? '?'}
                                        </span>
                                    )}
                                </p>
                                {perImage ? (
                                    <p>
                                        {upstreamTyped === null
                                            ? en
                                                ? 'Enter the upstream charge to calculate profit.'
                                                : '填入上游实扣可计算毛利。'
                                            : `${en ? 'Gross profit' : '毛利'} ¥${Number((estimate.customer_cny - upstreamTyped).toFixed(6))}`}
                                    </p>
                                ) : estimate.upstream_cny === null ? (
                                    <p className="text-amber-600">
                                        {en
                                            ? 'Set the buy rate on the tiers tab first.'
                                            : '先在「档次与利润」里填这个档次的进货率。'}
                                    </p>
                                ) : (
                                    <>
                                        <p>
                                            {en ? 'Should cost' : '应付'} ¥{Number(estimate.upstream_cny.toFixed(6))}
                                            <span className={`ml-1 text-xs ${muted}`}>
                                                {en ? 'profit' : '毛利'} ¥
                                                {Number((estimate.customer_cny - estimate.upstream_cny).toFixed(6))}
                                            </span>
                                        </p>
                                        {upstreamOk !== null && (
                                            <p>
                                                {en ? 'Charged' : '实扣'} ¥{upstreamTyped}{' '}
                                                <Verdict ok={upstreamOk} en={en} />
                                                {!upstreamOk && (
                                                    <span className={`ml-1 text-xs ${muted}`}>
                                                        {en ? 'implied buy rate' : '反推进货率'}{' '}
                                                        {estimate.official_usd > 0
                                                            ? Number(
                                                                  (
                                                                      upstreamTyped! /
                                                                      (estimate.official_usd * units.base_fx)
                                                                  ).toFixed(4),
                                                              )
                                                            : '—'}
                                                    </span>
                                                )}
                                            </p>
                                        )}
                                    </>
                                )}
                            </div>
                        </div>
                        {hints.map((hint) => (
                            <p key={hint} className="text-xs text-amber-600">
                                ⚠ {hint}
                            </p>
                        ))}
                    </div>
                )
            )}
            {hints.length > 0 && !estimate && (
                <div className="space-y-1">
                    {hints.map((hint) => (
                        <p key={hint} className="text-xs text-amber-600">
                            ⚠ {hint}
                        </p>
                    ))}
                </div>
            )}
        </div>
    );
}
