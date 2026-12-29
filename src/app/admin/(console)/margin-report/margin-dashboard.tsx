'use client';

import { Fragment, Suspense, useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import {
    Bar,
    BarChart,
    CartesianGrid,
    Legend,
    Line,
    LineChart,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from 'recharts';
import { BillingGroupLabel } from '@/components/admin/BillingGroupLabel';
import type { ActualMarginReport, MarginChargeDetail, MarginTotals } from '@/lib/billing/actual-margin';
import type { ProfitOverview, ProfitTransaction } from '@/lib/billing/profit-overview';

const dates = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });
const money = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 8 });
const fmt = (value: string | null) => (value === null ? '—' : '$' + money.format(Number(value)));

function period(days: number) {
    const now = Date.now();
    return { start: dates.format(new Date(now - (days - 1) * 86_400_000)), end: dates.format(new Date(now)) };
}

const example = {
    entries: [
        {
            channel_id: 24,
            reference_kind: 'task',
            reference_id: 'example-task-id',
            amount: '1.234567',
            currency: 'USD',
            cny_per_unit: '1',
            status: 'verified',
            evidence: '供应商账单编号',
        },
    ],
};

const errors: Record<string, string> = {
    source_missing: '请配置 new-api 账单只读连接。',
    source_unavailable: '暂时无法读取 new-api 账单。',
    invalid_period: '请选择 2026 年 8 月 25 日及以后有效日期，单次可查看 93 天。',
    range_too_large: '所选期间超过 8 万条账单记录，请缩小日期范围。',
    invalid_invoice: '账单格式有误，请对照模板检查。',
    file_too_large: '文件过大，请分批导入。',
    duplicate_in_batch: '账单内有重复的渠道和请求编号。',
    conflicting_cost: '同一个请求已有不同的采购记录，请核对账单。',
    import_unavailable: '暂时无法保存供应商账单。',
    unauthorized: '请以超级管理员身份登录。',
};

function invoiceTemplate() {
    const blob = new Blob([JSON.stringify(example, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'supplier-invoice-template.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function CostImport({ panel, button, onSaved }: { panel: string; button: string; onSaved: () => void }) {
    const [file, setFile] = useState<File>();
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!file || busy) return;
        setBusy(true);
        setNotice(undefined);
        try {
            if (file.size > 800_000) {
                setNotice({ error: true, text: errors.file_too_large });
                return;
            }
            const response = await fetch('/api/admin/margin-report/import', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: (await file.text()).replace(/^\uFEFF/, ''),
            });
            const result = await response.json();
            if (!response.ok) {
                const line = typeof result.row === 'number' ? ' 位置为第 ' + (result.row + 1) + ' 条。' : '';
                setNotice({ error: true, text: (errors[result.error] ?? '导入失败。') + line });
                return;
            }
            setNotice({
                text:
                    '新增 ' +
                    result.inserted +
                    ' 条，核验 ' +
                    result.promoted +
                    ' 条，已存在 ' +
                    result.duplicates +
                    ' 条。',
            });
            onSaved();
        } catch {
            setNotice({ error: true, text: '导入失败，请重试。' });
        } finally {
            setBusy(false);
        }
    }
    return (
        <details className={panel + ' p-4'}>
            <summary className="cursor-pointer font-medium">导入上游账单</summary>
            <form className="mt-3 space-y-3" onSubmit={submit}>
                <p className="text-sm">
                    用渠道编号和任务 ID 或请求 ID 匹配。每条填写最终净采购金额（平台 $）和账单凭据。按模板填写
                    USD，比例为 1。
                </p>
                <div className="flex flex-wrap items-end gap-3">
                    <button type="button" className={button} onClick={invoiceTemplate}>
                        下载导入模板
                    </button>
                    <label className="flex flex-col gap-1 text-sm">
                        账单文件（JSON）
                        <input
                            type="file"
                            accept=".json,application/json"
                            onChange={(event) => setFile(event.target.files?.[0])}
                        />
                    </label>
                    <button type="submit" disabled={!file || busy} className={button}>
                        {busy ? '导入中…' : '确认导入'}
                    </button>
                </div>
                {notice && (
                    <p
                        role={notice.error ? 'alert' : 'status'}
                        className={'text-sm ' + (notice.error ? 'text-red-500' : '')}
                    >
                        {notice.text}
                    </p>
                )}
            </form>
        </details>
    );
}

function Coverage({ total }: { total: MarginTotals }) {
    if (!total.calls) return <span>无用量</span>;
    return (
        <>
            <span className="whitespace-nowrap">
                {total.verifiedCalls.toLocaleString()} / {total.calls.toLocaleString()} 已对账
            </span>
            {total.pendingCalls > 0 && (
                <span className="block whitespace-nowrap text-xs opacity-75">
                    {total.pendingCalls.toLocaleString()} 笔待对账
                </span>
            )}
            {total.estimatedCalls > 0 && (
                <span className="block whitespace-nowrap text-xs opacity-75">
                    {total.estimatedCalls.toLocaleString()} 笔估算
                </span>
            )}
        </>
    );
}

function Amounts({ total }: { total: MarginTotals }) {
    const prefix = total.estimatedCalls > 0 ? '约 ' : '';
    const cost = prefix + fmt(total.combinedCostCny);
    const profit = total.combinedProfitCny;
    const amountClass = 'whitespace-nowrap px-3 py-3 text-right tabular-nums';
    const lossClass = profit !== null && Number(profit) < 0 ? ' text-red-600 dark:text-red-300' : '';
    return (
        <>
            <td className={amountClass}>{total.calls.toLocaleString()}</td>
            <td className={amountClass}>{fmt(total.netCny)}</td>
            <td className={amountClass}>{total.calls ? cost : '—'}</td>
            <td className={amountClass + ' font-medium' + lossClass}>{total.calls ? prefix + fmt(profit) : '—'}</td>
            <td className={amountClass + lossClass}>
                {total.combinedMarginPct === null ? '—' : Number(total.combinedMarginPct).toFixed(1) + '%'}
            </td>
            <td className="px-3 py-3 text-right text-xs">
                <Coverage total={total} />
            </td>
        </>
    );
}

const chargeTime = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    dateStyle: 'short',
    timeStyle: 'medium',
});
const refLabel = { task: '任务 ID', upstream: '上游请求 ID', request: '请求 ID' };
const detailStatus = { verified: '已对账', estimated: '估算', pending: '待对账' };

type MarginDashboardData = ActualMarginReport & {
    profitOverview: ProfitOverview;
    review: {
        day: string;
        status: 'running' | 'done' | 'partial' | 'failed';
        started_at: string;
        finished_at: string | null;
        result: {
            verified: number;
            matched: number;
            corrected: number;
            conflict: number;
            unmatched: number;
            failed: number;
            unconfigured: number;
            unlinked: number;
            deferred: number;
            kemei: boolean;
            aigas: boolean;
        } | null;
    } | null;
};

function ReviewStatus({ review }: { review: MarginDashboardData['review'] }) {
    const status = { running: '复核中', done: '复核完成', partial: '仍有待核项', failed: '复核异常' };
    const counts = review?.result;
    return (
        <div className="space-y-1">
            <p className="font-medium">
                每天北京时间 09:00 复核供应商实扣 ·{' '}
                {review
                    ? chargeTime.format(new Date(review.finished_at ?? review.started_at)) + ' ' + status[review.status]
                    : '尚无复核记录'}
            </p>
            {counts && (
                <>
                    <p>
                        可美{counts.kemei ? '已配置' : '待配置'} · AIGAS{counts.aigas ? '已配置' : '待配置'} ·
                        派大星等其他渠道按导入账单核对
                    </p>
                    <p>
                        本轮新增 {counts.verified} 笔 · 一致 {counts.matched} 笔 · 冲正 {counts.corrected} 笔 · 冲突{' '}
                        {counts.conflict} 笔 · 匹配待核 {counts.unmatched} 笔 · 缺配置 {counts.unconfigured} 笔 ·
                        缺关联或需导入 {counts.unlinked} 笔 · 暂缓核对 {counts.deferred} 笔 · 查询异常 {counts.failed}{' '}
                        笔
                    </p>
                </>
            )}
        </div>
    );
}

function CostDetail({
    row,
}: {
    row: Pick<MarginChargeDetail, 'estimateCny' | 'costCny' | 'costDeltaCny' | 'verifiedAt' | 'roundingOnly'>;
}) {
    return (
        <>
            {row.estimateCny != null && !row.verifiedAt && row.costDeltaCny == null ? '约 ' : ''}
            {fmt(row.costCny)}
            {row.costDeltaCny != null && (
                <div className="text-xs opacity-80">
                    预估 {fmt(row.estimateCny ?? null)}
                    <br />
                    {row.roundingOnly ? '舍入差额' : '差额'} {fmt(row.costDeltaCny)}
                </div>
            )}
        </>
    );
}

function ProfitChart({ data, theme }: { data: ProfitOverview['daily']; theme: boolean }) {
    const axis = theme ? '#94a3b8' : '#64748b';
    const grid = theme ? '#334155' : '#e2e8f0';
    const interval = data.length > 30 ? Math.ceil(data.length / 12) - 1 : 0;
    return (
        <section className="p-4" aria-label="每日平台与代理利润趋势">
            <h2 className="mb-3 text-base font-semibold">每日利润趋势</h2>
            <div className="mb-3 flex flex-wrap gap-x-5 gap-y-2 text-xs">
                <span className="text-indigo-500">平台合计毛利</span>
                <span className="text-amber-500">其中估算毛利</span>
                <span className="text-emerald-500">代理零售毛利</span>
            </div>
            <ResponsiveContainer width="100%" height={320}>
                <LineChart data={data} margin={{ top: 8, right: 16, bottom: 8, left: 8 }}>
                    <CartesianGrid stroke={grid} strokeDasharray="3 3" />
                    <XAxis dataKey="date" tick={{ fill: axis, fontSize: 12 }} tickLine={false} interval={interval} />
                    <YAxis tickFormatter={(value: number) => '$' + value.toLocaleString()} tick={{ fill: axis }} />
                    <Tooltip
                        formatter={(value, name) => ['$' + Number(value ?? 0).toFixed(4), String(name)]}
                        labelFormatter={(label) => '北京时间 ' + label}
                    />
                    <Line
                        type="monotone"
                        dataKey="platformProfitCny"
                        name="平台合计毛利"
                        stroke="#6366f1"
                        strokeWidth={2}
                        dot={false}
                    />
                    <Line
                        type="monotone"
                        dataKey="estimatedPlatformProfitCny"
                        name="其中估算毛利"
                        stroke="#f59e0b"
                        strokeWidth={2}
                        strokeDasharray="5 4"
                        dot={false}
                    />
                    <Line
                        type="monotone"
                        dataKey="agentProfitCny"
                        name="代理零售毛利"
                        stroke="#10b981"
                        strokeWidth={2}
                        dot={false}
                    />
                </LineChart>
            </ResponsiveContainer>
            <h3 className="mb-3 mt-7 text-sm font-semibold">每日各层毛利对比</h3>
            <ResponsiveContainer width="100%" height={320}>
                <BarChart data={data} margin={{ top: 8, right: 16, bottom: 8, left: 8 }}>
                    <CartesianGrid stroke={grid} strokeDasharray="3 3" />
                    <XAxis dataKey="date" tick={{ fill: axis, fontSize: 12 }} tickLine={false} interval={interval} />
                    <YAxis tickFormatter={(value: number) => '$' + value.toLocaleString()} tick={{ fill: axis }} />
                    <Tooltip
                        formatter={(value, name) => ['$' + Number(value ?? 0).toFixed(4), String(name)]}
                        labelFormatter={(label) => '北京时间 ' + label}
                    />
                    <Legend />
                    <Bar dataKey="mainPlatformProfitCny" name="主站客户毛利" fill="#6366f1" />
                    <Bar dataKey="partnerPlatformProfitCny" name="代理批发毛利" fill="#f59e0b" />
                    <Bar dataKey="agentProfitCny" name="代理客户毛利" fill="#10b981" />
                </BarChart>
            </ResponsiveContainer>
            <p className="mt-2 text-xs opacity-70">按结算日汇总，平台合计包含估算部分。</p>
        </section>
    );
}

function ProfitTransactions({
    query,
    theme,
    panel,
    button,
}: {
    query: string;
    theme: boolean;
    panel: string;
    button: string;
}) {
    const [page, setPage] = useState(1);
    const [type, setType] = useState('all');
    const [status, setStatus] = useState('all');
    const [result, setResult] = useState<{
        key: string;
        transactions: ProfitTransaction[];
        total: number;
        failed?: boolean;
    }>();
    const key = query + ':' + type + ':' + status + ':' + page;
    useEffect(() => {
        const controller = new AbortController();
        const params = new URLSearchParams(query);
        params.set('view', 'transactions');
        params.set('page', String(page));
        params.set('status', status);
        if (type !== 'all') params.set('type', type);
        async function load() {
            try {
                const response = await fetch('/api/admin/margin-report?' + params, {
                    signal: controller.signal,
                    cache: 'no-store',
                });
                if (!response.ok) throw new Error();
                const payload = await response.json();
                if (!controller.signal.aborted)
                    setResult({ key, transactions: payload.transactions, total: payload.total });
            } catch {
                if (!controller.signal.aborted) setResult({ key, transactions: [], total: 0, failed: true });
            }
        }
        void load();
        return () => controller.abort();
    }, [key, page, query, status, type]);
    const textMuted = theme ? 'text-slate-400' : 'text-slate-600';
    const transactions = result?.key === key ? result.transactions : undefined;
    return (
        <section className={panel}>
            <div className="flex flex-wrap items-end justify-between gap-3 p-4">
                <div>
                    <h2 className="text-base font-semibold">逐笔结算利润</h2>
                    <p className={'mt-1 text-xs ' + textMuted}>预估按采购价和用量计算，差额为供应商实扣减预估成本。</p>
                </div>
                <label className="ml-auto flex flex-col gap-1 text-sm">
                    采购核对
                    <select
                        className={button}
                        value={status}
                        onChange={(event) => {
                            setStatus(event.target.value);
                            setPage(1);
                        }}
                    >
                        <option value="all">全部</option>
                        <option value="estimated">估算</option>
                        <option value="verified">已对账</option>
                        <option value="difference">实扣差额（排除舍入）</option>
                        <option value="pending">待核</option>
                        <option value="missing">缺采购价</option>
                    </select>
                </label>
                <label className="flex flex-col gap-1 text-sm">
                    业务范围
                    <select
                        className={button}
                        value={type}
                        onChange={(event) => {
                            setType(event.target.value);
                            setPage(1);
                        }}
                    >
                        <option value="all">全部</option>
                        <option value="main_customer">主站客户</option>
                        <option value="partner_customer">代理客户</option>
                        <option value="partner_self">代理自用</option>
                    </select>
                </label>
            </div>
            {transactions === undefined ? (
                <p role="status" className="p-4 text-sm">
                    正在读取逐笔利润…
                </p>
            ) : result?.failed ? (
                <p role="alert" className="p-4 text-sm">
                    逐笔利润读取失败，请刷新后重试。
                </p>
            ) : transactions.length === 0 ? (
                <p className={'p-4 text-sm ' + textMuted}>所选期间没有结算记录。</p>
            ) : (
                <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="逐笔结算利润表">
                    <table className="w-full min-w-[1120px] text-left text-xs">
                        <thead className={textMuted}>
                            <tr>
                                {[
                                    '结算时间',
                                    '业务 / 代理',
                                    '模型 / 分组 / 渠道',
                                    '客户净收',
                                    '平台收入',
                                    '采购成本',
                                    '平台毛利',
                                    '代理毛利',
                                    '核对状态',
                                ].map((label) => (
                                    <th key={label} scope="col" className="whitespace-nowrap px-3 py-3 font-medium">
                                        {label}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {transactions.map((transaction) => {
                                const platformProfit =
                                    transaction.platformStatus === 'estimated'
                                        ? transaction.estimatedPlatformProfitCny
                                        : transaction.platformProfitCny;
                                const profitLabel =
                                    transaction.platformStatus === 'estimated' && platformProfit !== null
                                        ? '约 ' + fmt(platformProfit)
                                        : fmt(platformProfit);
                                return (
                                    <tr key={transaction.id} className="border-t border-slate-200/70 align-top">
                                        <td className="whitespace-nowrap px-3 py-3">
                                            {chargeTime.format(new Date(transaction.time * 1_000))}
                                        </td>
                                        <td className="px-3 py-3">
                                            <div className="font-medium">{transaction.businessLabel}</div>
                                            <div className={textMuted}>{transaction.customerLabel}</div>
                                            {transaction.partnerName && (
                                                <div className={textMuted}>{transaction.partnerName}</div>
                                            )}
                                        </td>
                                        <td className="px-3 py-3">
                                            <div>{transaction.model}</div>
                                            <div className={textMuted}>
                                                {transaction.group} · #{transaction.channelId} {transaction.channelName}
                                            </div>
                                            <details className="mt-1">
                                                <summary className="cursor-pointer underline">结算编号</summary>
                                                {transaction.references.map(([kind, reference]) => (
                                                    <div key={kind + ':' + reference}>
                                                        {refLabel[kind]} <code>{reference}</code>
                                                    </div>
                                                ))}
                                                {!transaction.references.length && '无可用编号'}
                                            </details>
                                        </td>
                                        <td className="whitespace-nowrap px-3 py-3">
                                            {fmt(transaction.customerRevenueCny)}
                                        </td>
                                        <td className="whitespace-nowrap px-3 py-3">
                                            {fmt(transaction.platformRevenueCny)}
                                        </td>
                                        <td className="whitespace-nowrap px-3 py-3">
                                            <CostDetail row={transaction} />
                                        </td>
                                        <td className="whitespace-nowrap px-3 py-3 font-medium">{profitLabel}</td>
                                        <td className="whitespace-nowrap px-3 py-3">
                                            {transaction.business === 'partner_customer'
                                                ? fmt(transaction.partnerProfitCny)
                                                : '—'}
                                        </td>
                                        <td className="whitespace-nowrap px-3 py-3">
                                            <span>
                                                {transaction.pendingReason ?? detailStatus[transaction.platformStatus]}
                                            </span>
                                            {transaction.verifiedAt && (
                                                <span className="block text-xs opacity-80">
                                                    {chargeTime.format(new Date(transaction.verifiedAt))}
                                                </span>
                                            )}
                                            {transaction.business === 'partner_customer' && (
                                                <span className="block">
                                                    代理{' '}
                                                    {transaction.partnerStatus === 'verified' ? '已结算' : '待结算'}
                                                </span>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                    <div className="flex items-center justify-end gap-3 p-3">
                        <button type="button" className={button} disabled={page <= 1} onClick={() => setPage(page - 1)}>
                            上一页
                        </button>
                        <span className="text-xs">
                            {page} / {Math.max(1, Math.ceil((result?.total ?? 0) / 25))} · 共{' '}
                            {result?.total.toLocaleString()} 笔
                        </span>
                        <button
                            type="button"
                            className={button}
                            disabled={page * 25 >= (result?.total ?? 0)}
                            onClick={() => setPage(page + 1)}
                        >
                            下一页
                        </button>
                    </div>
                </div>
            )}
        </section>
    );
}

function ChannelCharges({ query, button }: { query: string; button: string }) {
    const [page, setPage] = useState(1);
    const [result, setResult] = useState<{
        page: number;
        data?: { charges: MarginChargeDetail[]; total: number; pageSize: number };
        failed?: boolean;
    }>();
    useEffect(() => {
        const controller = new AbortController();
        async function load() {
            try {
                const response = await fetch('/api/admin/margin-report?' + query + '&page=' + page, {
                    signal: controller.signal,
                    cache: 'no-store',
                });
                if (!response.ok) throw new Error();
                const data = await response.json();
                if (!controller.signal.aborted) setResult({ page, data });
            } catch {
                if (!controller.signal.aborted) setResult({ page, failed: true });
            }
        }
        void load();
        return () => controller.abort();
    }, [page, query]);
    if (result?.page !== page) return <p role="status">正在读取渠道账单…</p>;
    if (!result.data) return <p role="alert">渠道账单加载失败。关闭后重新打开可重试。</p>;
    const { charges, total, pageSize } = result.data;
    return (
        <div className="space-y-2">
            <table className="w-full text-left text-xs">
                <thead>
                    <tr>
                        <th scope="col">时间（北京时间）</th>
                        <th scope="col">匹配编号</th>
                        <th scope="col" className="text-right">
                            客户净扣
                        </th>
                        <th scope="col" className="text-right">
                            采购成本
                        </th>
                        <th scope="col" className="text-right">
                            状态
                        </th>
                    </tr>
                </thead>
                <tbody>
                    {charges.map((charge) => (
                        <tr key={charge.id}>
                            <td className="whitespace-nowrap py-2 pr-3">
                                {chargeTime.format(new Date(charge.time * 1_000))}
                            </td>
                            <td className="py-2 pr-3">
                                {charge.references.map(([kind, ref]) => (
                                    <div key={kind + ':' + ref}>
                                        {refLabel[kind]} <code className="select-all">{ref}</code>
                                    </div>
                                ))}
                                {!charge.references.length && '—'}
                            </td>
                            <td className="text-right">{fmt(charge.netCny)}</td>
                            <td className="text-right">
                                <CostDetail row={charge} />
                            </td>
                            <td className="text-right">{charge.pendingReason ?? detailStatus[charge.status]}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
            <div className="flex items-center justify-end gap-2">
                <button type="button" className={button} disabled={page <= 1} onClick={() => setPage(page - 1)}>
                    上一页
                </button>
                <span>
                    {page} / {Math.max(1, Math.ceil(total / pageSize))}
                </span>
                <button
                    type="button"
                    className={button}
                    disabled={page * pageSize >= total}
                    onClick={() => setPage(page + 1)}
                >
                    下一页
                </button>
            </div>
        </div>
    );
}

function Dashboard() {
    const theme = useSearchParams().get('theme') === 'dark';
    const [range, setRange] = useState(() => period(30));
    const [draft, setDraft] = useState(range);
    const [refresh, setRefresh] = useState(0);
    const [search, setSearch] = useState('');
    const [focus, setFocus] = useState('all');
    const [open, setOpen] = useState<Set<string>>(() => new Set());
    const [channelDetail, setChannelDetail] = useState('');
    const [result, setResult] = useState<{ key: string; data?: MarginDashboardData; error?: string }>();
    const query = new URLSearchParams(range).toString();
    const key = query + ':' + refresh;
    const data = result?.key === key ? result.data : undefined;
    const error = result?.key === key ? result.error : undefined;

    useEffect(() => {
        const controller = new AbortController();
        async function load() {
            try {
                const response = await fetch('/api/admin/margin-report?' + query, {
                    signal: controller.signal,
                    cache: 'no-store',
                });
                const payload = await response.json();
                if (controller.signal.aborted) return;
                if (!response.ok) setResult({ key, error: response.status === 401 ? 'unauthorized' : payload.error });
                else setResult({ key, data: payload });
            } catch {
                if (!controller.signal.aborted) setResult({ key, error: 'report_unavailable' });
            }
        }
        void load();
        return () => controller.abort();
    }, [key, query]);

    const muted = theme ? 'text-slate-400' : 'text-slate-600';
    const border = theme ? 'border-slate-700' : 'border-slate-200';
    const panel = 'min-w-0 rounded-xl border ' + border + (theme ? ' bg-slate-900' : ' bg-white');
    const button =
        'min-h-10 rounded-lg border px-3 text-sm font-medium disabled:opacity-50 ' +
        border +
        (theme ? ' hover:bg-slate-800' : ' hover:bg-slate-100');
    const field = 'min-h-10 rounded-lg border bg-transparent px-3 text-sm ' + border + (theme ? ' scheme-dark' : '');
    const totals = data?.summary;
    const profit = data?.profitOverview;
    const models = (data?.models ?? []).filter((model) => {
        const term = search.trim().toLowerCase();
        return (
            (!term || model.model.toLowerCase().includes(term) || model.name.toLowerCase().includes(term)) &&
            (focus === 'all' ||
                (focus === 'loss' && model.combinedProfitCny !== null && Number(model.combinedProfitCny) < 0) ||
                (focus === 'pending' && model.pendingCalls > 0))
        );
    });
    const setPeriod = (days: number) => {
        const next = period(days);
        setRange(next);
        setDraft(next);
    };
    function toggle(model: string) {
        setOpen((previous) => {
            const next = new Set(previous);
            if (next.has(model)) next.delete(model);
            else next.add(model);
            return next;
        });
    }
    return (
        <main
            className={
                'mx-auto max-w-[1600px] space-y-4 px-3 py-5 sm:px-6 ' + (theme ? 'text-slate-100' : 'text-slate-900')
            }
        >
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h1 className="text-2xl font-semibold">模型毛利</h1>
                    <p className={'mt-1 text-sm ' + muted}>
                        按北京时间结算日统计，主站收入含管理员日常消费，已排除自动巡检。
                    </p>
                </div>
                <a
                    className={button + ' inline-flex items-center'}
                    href={'/admin/billing-shadow?theme=' + (theme ? 'dark' : 'light')}
                >
                    查看目录估算
                </a>
            </div>
            <form
                onSubmit={(event) => {
                    event.preventDefault();
                    setRange(draft);
                    setRefresh((value) => value + 1);
                }}
                className={panel + ' flex flex-wrap items-end gap-3 p-4'}
            >
                <label className="flex flex-col gap-1 text-sm">
                    开始日期
                    <input
                        required
                        type="date"
                        className={field}
                        value={draft.start}
                        onChange={(event) => setDraft({ ...draft, start: event.target.value })}
                    />
                </label>
                <label className="flex flex-col gap-1 text-sm">
                    结束日期
                    <input
                        required
                        type="date"
                        className={field}
                        value={draft.end}
                        onChange={(event) => setDraft({ ...draft, end: event.target.value })}
                    />
                </label>
                <button type="submit" className={button}>
                    查询
                </button>
                <button type="button" className={button} onClick={() => setPeriod(1)}>
                    今天
                </button>
                <button type="button" className={button} onClick={() => setPeriod(7)}>
                    近 7 天
                </button>
                <button type="button" className={button} onClick={() => setPeriod(30)}>
                    近 30 天
                </button>
                <span className={'self-center text-xs ' + muted}>北京时间</span>
            </form>
            {error ? (
                <p role="alert" className={panel + ' p-4 text-sm'}>
                    {errors[error] ?? '加载毛利看板失败。'}
                </p>
            ) : !totals ? (
                <p role="status" className={panel + ' p-4 text-sm'}>
                    正在读取账单…
                </p>
            ) : (
                <>
                    {profit && (
                        <>
                            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                                {[
                                    [
                                        '平台合计毛利',
                                        fmt(profit.platformTotal.combinedProfitCny),
                                        `含 ${profit.mainCustomers.estimatedCalls + profit.partnerWholesale.estimatedCalls} 笔估算 · ${profit.platformTotal.pendingCalls} 笔待核，其中 ${profit.platformTotal.missingPriceCalls} 笔缺采购价`,
                                    ],
                                    [
                                        '主站客户毛利',
                                        fmt(profit.mainCustomers.combinedProfitCny),
                                        `${profit.mainCustomers.verifiedCalls} 笔已对账 · ${profit.mainCustomers.estimatedCalls} 笔估算 · ${profit.mainCustomers.pendingCalls} 笔待核`,
                                    ],
                                    [
                                        '代理批发毛利',
                                        fmt(profit.partnerWholesale.combinedProfitCny),
                                        `含代理自用 · ${profit.partnerWholesale.verifiedCalls} 笔已对账 · ${profit.partnerWholesale.estimatedCalls} 笔估算 · ${profit.partnerWholesale.pendingCalls} 笔待核`,
                                    ],
                                    [
                                        '代理客户毛利',
                                        fmt(
                                            profit.agentRetail.verifiedCalls
                                                ? profit.agentRetail.verifiedProfitCny
                                                : null,
                                        ),
                                        `${profit.agentRetail.verifiedCalls} 笔已结算 · ${profit.agentRetail.pendingCalls} 笔待结算`,
                                    ],
                                    [
                                        '平台已对账毛利',
                                        fmt(
                                            profit.mainCustomers.verifiedCalls + profit.partnerWholesale.verifiedCalls
                                                ? profit.platformTotal.verifiedProfitCny
                                                : null,
                                        ),
                                        `${profit.mainCustomers.verifiedCalls + profit.partnerWholesale.verifiedCalls} 笔按供应商实扣计算`,
                                    ],
                                    [
                                        '采购实扣与预估差额',
                                        fmt(profit.platformTotal.costDeltaCny),
                                        `${profit.platformTotal.comparedCalls} 笔可比较 · 正数表示采购成本比预估高`,
                                    ],
                                ].map(([label, value, hint]) => (
                                    <section key={label} className={panel + ' p-4'}>
                                        <h2 className={'text-sm ' + muted}>{label}</h2>
                                        <p
                                            className={
                                                'mt-2 text-2xl font-semibold tabular-nums ' +
                                                (label.includes('毛利') && Number(value.replace(/[$,]/g, '')) < 0
                                                    ? 'text-red-600 dark:text-red-300'
                                                    : '')
                                            }
                                        >
                                            {value}
                                        </p>
                                        <p className={'mt-1 text-xs ' + muted}>{hint}</p>
                                    </section>
                                ))}
                            </div>
                            <section className={panel + ' space-y-2 px-4 py-3 text-xs ' + muted}>
                                <ReviewStatus review={data.review} />
                                <p>
                                    平台毛利按主站净收或代理批发收入减采购成本计算。实扣优先，尚未核实的按采购价估算，待核订单暂不计入。代理毛利按零售净收减批发结算计算。
                                </p>
                            </section>
                            <section className={panel}>
                                <ProfitChart data={profit.daily} theme={theme} />
                            </section>
                            <section className={panel + ' overflow-x-auto'}>
                                <div className="p-4">
                                    <h2 className="text-base font-semibold">每日利润汇总</h2>
                                    <p className={'mt-1 text-xs ' + muted}>
                                        主站和代理批发毛利均含估算，实扣核实后计入原结算日。
                                    </p>
                                </div>
                                <table className="w-full min-w-[760px] text-sm">
                                    <thead className={muted}>
                                        <tr>
                                            {[
                                                '日期（北京时间）',
                                                '主站客户毛利',
                                                '代理批发毛利',
                                                '平台合计毛利',
                                                '代理客户毛利',
                                                '已核 / 估算 / 待核',
                                            ].map((label) => (
                                                <th
                                                    key={label}
                                                    scope="col"
                                                    className="whitespace-nowrap px-4 py-3 text-right font-medium first:text-left"
                                                >
                                                    {label}
                                                </th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {profit.daily
                                            .slice()
                                            .reverse()
                                            .map((day) => (
                                                <tr key={day.date} className={'border-t ' + border}>
                                                    <td className="px-4 py-3">{day.date}</td>
                                                    <td className="px-4 py-3 text-right tabular-nums">
                                                        {fmt(day.mainPlatformProfitCny)}
                                                    </td>
                                                    <td className="px-4 py-3 text-right tabular-nums">
                                                        {fmt(day.partnerPlatformProfitCny)}
                                                    </td>
                                                    <td className="px-4 py-3 text-right font-medium tabular-nums">
                                                        {fmt(day.platformProfitCny)}
                                                    </td>
                                                    <td className="px-4 py-3 text-right tabular-nums">
                                                        {fmt(day.agentProfitCny)}
                                                    </td>
                                                    <td className="px-4 py-3 text-right tabular-nums">
                                                        {day.verifiedCalls} / {day.estimatedCalls} /{' '}
                                                        {day.pendingTransactions}
                                                    </td>
                                                </tr>
                                            ))}
                                    </tbody>
                                </table>
                            </section>
                            <ProfitTransactions key={key} query={query} theme={theme} panel={panel} button={button} />
                        </>
                    )}
                    <div className="sr-only" aria-live="polite">
                        {profit?.platformTotal.pendingCalls.toLocaleString()} 笔平台业务待核对。
                    </div>
                    {/* The model table below is restricted to main-site customers. */}
                    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4 sr-only">
                        {[
                            ['客户净扣', fmt(totals.netCny), totals.calls.toLocaleString() + ' 笔'],
                            [
                                '已对账采购成本',
                                fmt(totals.verifiedCostCny),
                                '对应客户净扣 ' + fmt(totals.verifiedNetCny),
                            ],
                            [
                                '已对账毛利',
                                fmt(totals.profitCny),
                                totals.marginPct === null
                                    ? '毛利率 —'
                                    : '毛利率 ' + Number(totals.marginPct).toFixed(1) + '%',
                            ],
                            [
                                '对账进度',
                                totals.verifiedCalls.toLocaleString() + ' / ' + totals.calls.toLocaleString(),
                                totals.pendingCalls.toLocaleString() + ' 笔待对账 · 净扣 ' + fmt(totals.pendingNetCny),
                            ],
                        ].map(([label, value, hint]) => (
                            <section key={label} className={panel + ' p-4'}>
                                <h2 className={'text-sm ' + muted}>{label}</h2>
                                <p
                                    className={
                                        'mt-2 text-2xl font-semibold tabular-nums ' +
                                        (label === '已对账毛利' && Number(totals.profitCny) < 0 ? 'text-red-600' : '')
                                    }
                                >
                                    {value}
                                </p>
                                <p className={'mt-1 text-xs ' + muted}>{hint}</p>
                            </section>
                        ))}
                    </div>
                    <section className={panel}>
                        <div className="flex flex-wrap items-end justify-between gap-3 p-4">
                            <h2 className="text-base font-semibold">
                                主站客户按模型{' '}
                                <span className={'text-sm font-normal ' + muted}>{models.length} 个</span>
                            </h2>
                            <div className="flex flex-wrap gap-3">
                                <label className="flex flex-col gap-1 text-sm">
                                    搜索模型
                                    <input
                                        className={field}
                                        type="search"
                                        value={search}
                                        onChange={(e) => setSearch(e.target.value)}
                                    />
                                </label>
                                <label className="flex flex-col gap-1 text-sm">
                                    查看
                                    <select className={field} value={focus} onChange={(e) => setFocus(e.target.value)}>
                                        <option value="all">全部</option>
                                        <option value="loss">亏损模型</option>
                                        <option value="pending">待对账</option>
                                    </select>
                                </label>
                            </div>
                        </div>
                        {models.length === 0 ? (
                            <p className={'p-4 text-sm ' + muted}>没有符合条件的模型。</p>
                        ) : (
                            <div
                                className="overflow-x-auto"
                                tabIndex={0}
                                role="region"
                                aria-label="主站客户模型毛利明细"
                            >
                                <table className="w-full min-w-[880px] text-sm">
                                    <thead className={muted}>
                                        <tr>
                                            {[
                                                '模型 / 渠道',
                                                '笔数',
                                                '客户净扣',
                                                '采购成本',
                                                '毛利',
                                                '毛利率',
                                                '对账进度',
                                            ].map((label, index) => (
                                                <th
                                                    scope="col"
                                                    key={label}
                                                    className={
                                                        'whitespace-nowrap px-3 py-3 font-medium ' +
                                                        (index ? 'text-right' : 'text-left')
                                                    }
                                                >
                                                    {label}
                                                </th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {models.map((model) => (
                                            <Fragment key={model.model}>
                                                <tr className={'border-t ' + border}>
                                                    <td className="px-3 py-2">
                                                        {model.channels.length ? (
                                                            <button
                                                                type="button"
                                                                aria-expanded={open.has(model.model)}
                                                                onClick={() => toggle(model.model)}
                                                                className="min-h-10 text-left font-semibold underline-offset-4 hover:underline"
                                                            >
                                                                <span aria-hidden="true">
                                                                    {open.has(model.model) ? '▾ ' : '▸ '}
                                                                </span>
                                                                {model.model}
                                                            </button>
                                                        ) : (
                                                            <span className="font-medium">{model.model}</span>
                                                        )}
                                                    </td>
                                                    <Amounts total={model} />
                                                </tr>
                                                {open.has(model.model) &&
                                                    model.channels.map((channel) => (
                                                        <Fragment key={JSON.stringify([channel.id, channel.group])}>
                                                            <tr
                                                                className={
                                                                    'border-t ' +
                                                                    border +
                                                                    (theme ? ' bg-slate-800/60' : ' bg-slate-50')
                                                                }
                                                            >
                                                                <td className="px-6 py-3 text-left">
                                                                    <BillingGroupLabel
                                                                        name={channel.groupName ?? channel.group}
                                                                        description={channel.groupDescription}
                                                                        className="block font-medium"
                                                                    />
                                                                    <div className={'text-xs ' + muted}>
                                                                        #{channel.id} {channel.name}
                                                                    </div>
                                                                    <button
                                                                        type="button"
                                                                        className="mt-1 text-xs underline underline-offset-2"
                                                                        aria-expanded={
                                                                            channelDetail ===
                                                                            JSON.stringify([
                                                                                model.model,
                                                                                channel.id,
                                                                                channel.group,
                                                                            ])
                                                                        }
                                                                        onClick={() => {
                                                                            const channelKey = JSON.stringify([
                                                                                model.model,
                                                                                channel.id,
                                                                                channel.group,
                                                                            ]);
                                                                            setChannelDetail(
                                                                                channelDetail === channelKey
                                                                                    ? ''
                                                                                    : channelKey,
                                                                            );
                                                                        }}
                                                                    >
                                                                        账单明细
                                                                    </button>
                                                                </td>
                                                                <Amounts total={channel} />
                                                            </tr>
                                                            {channelDetail ===
                                                                JSON.stringify([
                                                                    model.model,
                                                                    channel.id,
                                                                    channel.group,
                                                                ]) && (
                                                                <tr className={'border-t ' + border}>
                                                                    <td colSpan={7} className="p-4">
                                                                        <ChannelCharges
                                                                            key={key + channelDetail}
                                                                            button={button}
                                                                            query={new URLSearchParams({
                                                                                ...range,
                                                                                model: model.model,
                                                                                channel: String(channel.id),
                                                                                group: channel.group,
                                                                            }).toString()}
                                                                        />
                                                                    </td>
                                                                </tr>
                                                            )}
                                                        </Fragment>
                                                    ))}
                                            </Fragment>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </section>
                </>
            )}
            <CostImport panel={panel} button={button} onSaved={() => setRefresh((value) => value + 1)} />
        </main>
    );
}

export default function MarginDashboard() {
    return (
        <Suspense fallback={<p className="p-4">正在加载…</p>}>
            <Dashboard />
        </Suspense>
    );
}
