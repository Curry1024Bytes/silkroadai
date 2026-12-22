'use client';

import { useState, type ReactNode } from 'react';
import { ChevronDown, CircleAlert, CircleCheck, FilePenLine, Search } from 'lucide-react';
import type { SimpleCell, SimplePricingView, SimpleCatalogModel, SimpleTier } from '@/lib/admin/pricing-simple';
import type { CatalogAmounts, CatalogDiff, CatalogDiffField } from '@/lib/admin/pricing-simple-core';
import { formatTieredPrice } from '@/lib/models/tiered-pricing-details';
import CatalogTieredPriceDetails from './CatalogTieredPriceDetails';

export function overviewStatus(cell: SimpleCell) {
    if (cell.pending && (cell.status === 'unpriced' || cell.status === 'missing' || cell.status === 'ok'))
        return 'draft';
    return cell.status === 'ok' ? 'ok' : 'issue';
}

const fields: Record<CatalogDiffField, [string, string]> = {
    input: ['输入', 'Input'],
    output: ['输出', 'Output'],
    per_call: ['按次', 'Per call'],
    cache_read: ['缓存读', 'Cache read'],
    cache_write: ['缓存写', 'Cache write'],
    cache_write_1h: ['缓存写 1h', 'Cache write 1h'],
    cache_write_12h: ['缓存写 12h', 'Cache write 12h'],
    audio_input: ['音频输入', 'Audio input'],
    tier_count: ['阶梯档数', 'Tier count'],
    bound: ['档位上限', 'Tier bound'],
    billing_rule: ['计费规则', 'Billing rule'],
};

function diffLabel(diff: CatalogDiff, en: boolean) {
    if (diff.field === 'billing_rule') return en ? 'Catalog and billing rules differ.' : '目录与计费规则有差异。';
    const value = (amount: number | null) => {
        if (amount === null) return diff.field === 'bound' ? (en ? 'open' : '不封顶') : '—';
        return diff.field === 'tier_count' || diff.field === 'bound' ? amount.toLocaleString('en-US') : `¥${amount}`;
    };
    const tier = diff.tier === null ? '' : en ? `Tier ${diff.tier + 1} ` : `第${diff.tier + 1}档 `;
    return en
        ? `${tier}${fields[diff.field][1]} · catalog ${value(diff.catalog)} → billed ${value(diff.expected)}`
        : `${tier}${fields[diff.field][0]} · 目录 ${value(diff.catalog)} → 计费 ${value(diff.expected)}`;
}

const issueLabels = {
    mismatch: ['目录待同步', 'Out of sync'],
    missing: ['目录缺价', 'Missing price'],
    unpriced: ['未定价', 'Unpriced'],
    no_ratio: ['缺少倍率', 'No ratio'],
    invalid: ['计费规则异常', 'Invalid rule'],
    channel_unavailable: ['渠道读取失败', 'Channel unavailable'],
    channel_mismatch: ['渠道映射异常', 'Check channel'],
    formula: ['公式无法解析', 'Invalid formula'],
};

function statusText(cell: SimpleCell, en: boolean) {
    if (overviewStatus(cell) === 'draft') return en ? 'Draft' : '草稿';
    if (cell.status === 'ok') return en ? 'Matched' : '一致';
    return issueLabels[cell.issue ?? cell.status][en ? 1 : 0];
}

function priceRange(prices: number[]) {
    const low = Math.min(...prices);
    const high = Math.max(...prices);
    return low === high ? `¥${formatTieredPrice(low)}` : `¥${formatTieredPrice(low)} – ${formatTieredPrice(high)}`;
}

function priceSummary(amounts: CatalogAmounts | null, en: boolean) {
    if (!amounts) return null;
    const details = amounts.billing_details;
    const tokenUnit = en ? '1M tokens' : '百万 Token';
    if (details?.mode === 'media') {
        const units = {
            cny_per_image: ['按次', 'Per request'],
            cny_per_request: ['按次', 'Per call'],
            cny_per_second: ['按秒', 'Per second'],
        };
        const prices = [
            ...Object.values(details.resolution_prices),
            ...Object.values(details.reference_video_prices ?? {}),
        ];
        if (details.default_price !== null) prices.push(details.default_price);
        return {
            unit: units[details.unit][en ? 1 : 0],
            price: priceRange(prices),
            expand: prices.length > 1 || !!details.scheduled_discount || details.default_price === null,
        };
    }
    if (details?.mode === 'video_token')
        return { unit: tokenUnit, price: priceRange(details.cells.map((item) => item.price)), expand: true };
    if (details?.mode === 'time_token')
        return { unit: tokenUnit, price: en ? 'Peak / off-peak' : '分时段计费', expand: true };
    if (details?.mode === 'component_token')
        return { unit: tokenUnit, price: en ? 'By component' : '图文分项计费', expand: true };
    if (amounts.per_image_cny !== null)
        return { unit: en ? 'Per call' : '按次', price: `¥${amounts.per_image_cny}`, expand: false };
    const money = (value: number | null) => (value === null ? '—' : `¥${value}`);
    return {
        unit: `${tokenUnit} · ${en ? 'in / out' : '输入 / 输出'}`,
        price: `${money(amounts.input_cny_per_1m)} / ${money(amounts.output_cny_per_1m)}`,
        expand: !!details,
    };
}

type Row = { model: SimpleCatalogModel; tier: SimpleTier; cell: SimpleCell };
type LocaleTheme = { en: boolean; isDark: boolean };

function PriceRow({ model, tier, cell, en, isDark }: Row & LocaleTheme) {
    const [open, setOpen] = useState(false);
    const status = overviewStatus(cell);
    const muted = isDark ? 'text-slate-400' : 'text-slate-500';
    const colors = isDark
        ? { ok: 'text-emerald-300', issue: 'text-amber-300', draft: 'text-slate-300' }
        : { ok: 'text-emerald-700', issue: 'text-amber-800', draft: 'text-slate-600' };
    const Icon = { ok: CircleCheck, issue: CircleAlert, draft: FilePenLine }[status];
    const summary = priceSummary(cell.expected, en);
    const price =
        summary?.price ?? (cell.status === 'unpriced' ? (en ? 'Unpriced' : '待定价') : en ? 'Unverified' : '待核对');
    const details = cell.expected?.billing_details;
    const hasDiff = cell.diffs.length > 0;
    const label = `${model.display_name} · ${tier.newapi_group}`;
    const expandLabel = en ? `Price details for ${label}` : `${label} 价格明细`;
    return (
        <tbody
            className={`block border-b last:border-0 @4xl:table-row-group ${isDark ? 'border-slate-700 hover:bg-slate-800/60' : 'border-slate-100 hover:bg-slate-50/70'}`}
        >
            <tr className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 py-3 @4xl:table-row @4xl:[&>td]:px-4 @4xl:[&>td]:py-2.5">
                <td className="min-w-0 wrap-anywhere">
                    <div className="font-medium">{model.display_name}</div>
                    {model.slug !== model.display_name && <div className={`mt-0.5 text-xs ${muted}`}>{model.slug}</div>}
                </td>
                <td className="col-span-2 wrap-anywhere text-xs @4xl:text-sm">
                    <span title={tier.display_name}>{tier.newapi_group}</span>
                    {tier.ratio !== null && (
                        <span className={`ml-2 inline-block text-xs tabular-nums ${muted}`}>×{tier.ratio}</span>
                    )}
                </td>
                <td className={`text-xs text-balance wrap-anywhere @6xl:text-sm ${muted}`}>{summary?.unit ?? '—'}</td>
                <td className="text-right font-medium wrap-anywhere tabular-nums">
                    {summary?.expand || (hasDiff && details) ? (
                        <button
                            type="button"
                            aria-label={expandLabel}
                            aria-expanded={open}
                            title={expandLabel}
                            onClick={() => setOpen(!open)}
                            className={`inline-flex min-h-11 max-w-full cursor-pointer items-center justify-end gap-1.5 rounded text-right @4xl:-my-2 ${isDark ? 'text-emerald-300 hover:text-emerald-200' : 'text-emerald-700 hover:text-emerald-900'}`}
                        >
                            <span>{price}</span>
                            <ChevronDown
                                size={15}
                                aria-hidden
                                className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
                            />
                        </button>
                    ) : (
                        <span className={`${summary ? '' : muted} @4xl:pr-[1.3125rem]`}>{price}</span>
                    )}
                </td>
                <td className="col-start-2 row-start-1 text-right">
                    <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${colors[status]}`}>
                        <Icon size={14} aria-hidden className="shrink-0" />
                        {statusText(cell, en)}
                    </span>
                </td>
            </tr>
            {(hasDiff || (open && details) || cell.issue_detail) && (
                <tr className="block @4xl:table-row">
                    <td
                        colSpan={5}
                        className={`block wrap-anywhere px-3 py-3 text-xs @4xl:table-cell @4xl:px-5 ${isDark ? 'bg-slate-800' : 'bg-slate-50'}`}
                    >
                        {cell.issue_detail && (
                            <p className={`mb-2 ${colors.issue}`}>
                                {en ? 'Check reason' : '核对原因'}：{cell.issue_detail}
                            </p>
                        )}
                        {cell.diffs.map((diff) => (
                            <p key={`${diff.tier}-${diff.field}`} className={colors.issue}>
                                {diffLabel(diff, en)}
                            </p>
                        ))}
                        {open && details && (
                            <div className="grid gap-4 sm:grid-cols-2">
                                <div>
                                    <p className="mb-1 font-medium">{en ? 'Billing rates' : '计费明细'}</p>
                                    <CatalogTieredPriceDetails raw={details} en={en} expanded />
                                </div>
                                {hasDiff && cell.catalog?.billing_details && (
                                    <div>
                                        <p className="mb-1 font-medium">{en ? 'Catalog rates' : '目录明细'}</p>
                                        <CatalogTieredPriceDetails
                                            raw={cell.catalog.billing_details}
                                            en={en}
                                            expanded
                                        />
                                    </div>
                                )}
                            </div>
                        )}
                    </td>
                </tr>
            )}
        </tbody>
    );
}

type Props = LocaleTheme & { view: SimplePricingView; actions: ReactNode; children?: ReactNode };

export function PricingOverviewTable({ view, en, isDark, actions, children }: Props) {
    const [search, setSearch] = useState('');
    const [group, setGroup] = useState('');
    const [status, setStatus] = useState<'all' | ReturnType<typeof overviewStatus>>('all');
    const tiers = new Map(view.tiers.map((tier) => [tier.key, tier]));
    const query = search.trim().toLowerCase();
    const rows = view.models.flatMap((model) =>
        model.cells.flatMap((cell) => {
            const tier = tiers.get(cell.tier);
            if (!tier || (group && cell.tier !== group)) return [];
            if (
                query &&
                ![model.slug, model.display_name, cell.upstream_model, tier.newapi_group].some((text) =>
                    text.toLowerCase().includes(query),
                )
            )
                return [];
            return [{ model, tier, cell }];
        }),
    );
    const filters = [
        ['all', en ? 'All' : '全部'],
        ['ok', en ? 'Matched' : '一致'],
        ['issue', en ? 'Issues' : '待处理'],
        ['draft', en ? 'Drafts' : '草稿'],
    ] as const;
    const counts = { all: rows.length, ok: 0, issue: 0, draft: 0 };
    for (const row of rows) counts[overviewStatus(row.cell)]++;
    const visible = rows.filter((row) => status === 'all' || status === overviewStatus(row.cell));
    const muted = isDark ? 'text-slate-400' : 'text-slate-500';
    const field = `min-h-10 min-w-0 rounded-lg border px-3 text-sm ${isDark ? 'border-slate-600 bg-slate-900' : 'border-slate-200 bg-white'}`;
    return (
        <div className={`@container space-y-3 text-sm ${isDark ? 'text-slate-100' : 'text-slate-800'}`}>
            <div className="flex flex-wrap items-center gap-2 @6xl:gap-3">
                <label className="relative min-w-0 basis-full @2xl:basis-60">
                    <Search size={16} aria-hidden className={`absolute top-1/2 left-3 -translate-y-1/2 ${muted}`} />
                    <input
                        type="search"
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                        aria-label={en ? 'Search models or groups' : '搜索模型或分组'}
                        placeholder={en ? 'Search models or groups' : '搜索模型或分组'}
                        className={`${field} w-full pl-9`}
                    />
                </label>
                <select
                    aria-label={en ? 'Billing group' : '计费分组'}
                    value={group}
                    onChange={(event) => setGroup(event.target.value)}
                    className={`${field} max-w-full flex-1 cursor-pointer @2xl:max-w-56`}
                >
                    <option value="">{en ? 'All groups' : '全部分组'}</option>
                    {view.tiers.map((tier) => (
                        <option value={tier.key} key={tier.id}>
                            {tier.newapi_group}
                        </option>
                    ))}
                </select>
                <div className="ml-auto flex flex-wrap gap-2 @6xl:order-last">{actions}</div>
                <div
                    role="group"
                    aria-label={en ? 'Price status' : '价格状态'}
                    className={`grid w-full grid-cols-4 gap-1 rounded-lg p-1 @lg:w-fit @lg:grid-cols-[repeat(4,auto)] ${isDark ? 'bg-slate-800' : 'bg-slate-100'}`}
                >
                    {filters.map(([key, label]) => (
                        <button
                            type="button"
                            key={key}
                            aria-pressed={key === status}
                            onClick={() => setStatus(key)}
                            className={`flex min-h-10 cursor-pointer flex-wrap items-center justify-center gap-x-1.5 rounded-md px-1 py-1 text-xs @lg:px-3 @lg:text-sm @6xl:min-h-8 ${key === status ? (isDark ? 'bg-slate-700 font-medium text-white' : 'bg-white font-medium text-slate-900 shadow-sm') : isDark ? 'text-slate-300 hover:bg-slate-700' : 'text-slate-600 hover:bg-slate-200/70'}`}
                        >
                            {label}
                            <span
                                className={`tabular-nums ${key === 'issue' && counts.issue ? (isDark ? 'text-amber-300' : 'text-amber-800') : muted}`}
                            >
                                {counts[key]}
                            </span>
                        </button>
                    ))}
                </div>
            </div>
            {children}
            <table className="block w-full text-left @4xl:table @4xl:table-fixed">
                <caption className="sr-only">
                    {en ? 'Billing prices compared with the catalog' : '计费单价与目录价格核对'}
                </caption>
                <thead
                    className={`sr-only @4xl:not-sr-only ${isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-50 text-slate-600'}`}
                >
                    <tr className="text-xs [&>th]:px-4 [&>th]:py-3 [&>th]:font-medium">
                        <th scope="col" className="w-[28%]">
                            {en ? 'Model' : '模型'}
                        </th>
                        <th scope="col" className="w-[22%]">
                            {en ? 'Group · ratio' : '分组 · 倍率'}
                        </th>
                        <th scope="col" className="w-[17%]">
                            {en ? 'Billing unit' : '计费方式'}
                        </th>
                        <th scope="col" className="w-[19%] text-right">
                            <span className="pr-[1.3125rem]">{en ? 'Billing rate' : '计费单价'}</span>
                        </th>
                        <th scope="col" className="w-[14%] text-right">
                            {en ? 'Catalog status' : '目录核对'}
                        </th>
                    </tr>
                </thead>
                {visible.map(({ model, tier, cell }) => (
                    <PriceRow
                        key={`${model.id}-${tier.id}`}
                        model={model}
                        tier={tier}
                        cell={cell}
                        en={en}
                        isDark={isDark}
                    />
                ))}
                {!visible.length && (
                    <tbody className="block @4xl:table-row-group">
                        <tr className="block @4xl:table-row">
                            <td className={`block py-10 text-center @4xl:table-cell ${muted}`} colSpan={5}>
                                {status === 'issue' && rows.length
                                    ? en
                                        ? 'No issues in this selection'
                                        : '当前范围内没有待处理项'
                                    : en
                                      ? 'No matching prices'
                                      : '没有符合条件的价格'}
                            </td>
                        </tr>
                    </tbody>
                )}
            </table>
        </div>
    );
}
