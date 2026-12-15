'use client';
import { useState } from 'react';
import useSWR from 'swr';
import { Button } from '@/components/ui/Button';
import type { Locale } from '@/lib/i18n';

const endpoint = '/api/admin/model-quality/probes';
type ProbeSummary = {
    enabled: boolean;
    budget: number;
    accountId: string | null;
    available: boolean;
    charged: number;
    held: number;
    sent: number;
    pending: number;
    hourly: number;
    images: number;
    recent: { group_key: string; model_slug: string; finished_at: string; reason: string; attempt: number }[];
};
async function load() {
    const response = await fetch(endpoint, { cache: 'no-store' });
    if (!response.ok) throw new Error('unavailable');
    return (await response.json()) as ProbeSummary;
}
export function ProbeSettingsPanel({
    locale,
    panel,
    accounts,
}: {
    locale: Locale;
    panel: string;
    accounts: { id: string; label: string }[];
}) {
    const zh = locale === 'zh';
    const { data, error, mutate } = useSWR<ProbeSummary>(endpoint, load, { refreshInterval: 30000 });
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    const [draft, setDraft] = useState<number>();
    const account = accounts[0];
    const budget = draft ?? data?.budget ?? 15;
    const money = (value: number) => `¥${value.toFixed(4)}`;
    const enabled = data?.enabled;
    async function save(start: boolean) {
        if (!data || busy) return;
        if (
            start &&
            !window.confirm(
                zh
                    ? `启用后会使用 ${account.label} 的余额，按分组发起真实请求，每日预算 ¥${budget}。确认启用？`
                    : `Charge ${account.label} for scheduled checks with a daily budget of ¥${budget}?`,
            )
        )
            return;
        setBusy(true);
        setFailed(false);
        try {
            const response = await fetch(endpoint, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    enabled: start,
                    accountId: start ? account.id : data.accountId,
                    budget: start ? budget : data.budget,
                }),
            });
            if (!response.ok) throw new Error('failed');
            await mutate();
            setDraft(undefined);
        } catch {
            setFailed(true);
        } finally {
            setBusy(false);
        }
    }
    const blocked = data && data.charged + data.held + 0.05 > data.budget;
    return (
        <section className={`space-y-4 rounded-xl border p-4 sm:p-5 ${panel}`} aria-labelledby="platform-probe-title">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-semibold" id="platform-probe-title">
                    {zh ? '模型广场 · 平台实测' : 'Model plaza · Platform probes'}
                </h2>
                {data && (
                    <span className="rounded-full border px-2.5 py-1 text-xs">
                        {!enabled
                            ? zh
                                ? '已暂停'
                                : 'Paused'
                            : !data.available || data.accountId !== account?.id
                              ? zh
                                  ? '检测账号或调度不可用'
                                  : 'Account or scheduler unavailable'
                              : blocked
                                ? zh
                                    ? '预算不足，已暂停'
                                    : 'Budget reached'
                                : zh
                                  ? '定时检测中'
                                  : 'Scheduled'}
                    </span>
                )}
            </div>
            <p className="text-sm leading-6 opacity-80">
                {zh
                    ? '独立于质量检测。每小时对各分组做轻量请求，每 6 小时生成一张低成本图片。跳过视频和音频。确认失败且已对账后，5 分钟后最多复测一次。'
                    : 'Independent of benchmarks. Hourly lightweight checks and one low-cost image per group every six hours. Video and audio excluded. One retry after five minutes for settled failures.'}
            </p>
            {data && (
                <>
                    <dl className="grid grid-cols-2 gap-3 rounded-lg bg-slate-500/5 p-3 text-sm tabular-nums sm:grid-cols-4">
                        {[
                            [zh ? '每小时 / 每 6 小时' : 'Hourly / 6-hourly', `${data.hourly} / ${data.images}`],
                            [zh ? '今日调用' : 'Sent today', data.sent],
                            [zh ? '已对账 / 日预算' : 'Settled / limit', `${money(data.charged)} / ¥${data.budget}`],
                            [zh ? '预留费用 · 待对账' : 'Reserved · pending', `${money(data.held)} · ${data.pending}`],
                        ].map(([label, value]) => (
                            <div key={label}>
                                <dt className="text-xs opacity-75">{label}</dt>
                                <dd className="mt-1 font-semibold">{value}</dd>
                            </div>
                        ))}
                    </dl>
                    <div className="flex flex-wrap items-center gap-3 text-sm">
                        <span>{account?.label ?? (zh ? '专用检测账号未就绪' : 'Dedicated account unavailable')}</span>
                        <label className="flex items-center gap-2">
                            {zh ? '每日预算（元）' : 'Daily limit (CNY)'}
                            <input
                                type="number"
                                min="1"
                                max="15"
                                step="1"
                                className="w-20 rounded-lg border bg-transparent px-2 py-2"
                                disabled={busy || enabled}
                                value={Number.isFinite(budget) ? budget : ''}
                                onChange={(e) => setDraft(e.currentTarget.valueAsNumber)}
                            />
                        </label>
                        <Button
                            type="button"
                            className="sm:ml-auto"
                            disabled={
                                busy ||
                                (!enabled &&
                                    (!account ||
                                        !data.available ||
                                        !Number.isInteger(budget) ||
                                        budget < 1 ||
                                        budget > 15))
                            }
                            onClick={() => void save(!enabled)}
                        >
                            {enabled ? (zh ? '暂停实测' : 'Pause checks') : zh ? '启用付费实测' : 'Enable paid checks'}
                        </Button>
                    </div>
                    <p className="text-xs leading-5 opacity-75">
                        {zh
                            ? '北京时间零点重置，未结清的费用继续预留。暂停后停止新请求，已发出的请求继续对账。'
                            : 'Resets at midnight Beijing time. Outstanding holds carry over. Pausing stops new requests while reconciliation continues.'}
                    </p>
                    {data.recent.length > 0 && (
                        <details className="text-xs">
                            <summary className="cursor-pointer">{zh ? '最近异常记录' : 'Recent issues'}</summary>
                            {data.recent.map((row) => (
                                <p
                                    key={`${row.finished_at}-${row.group_key}-${row.model_slug}`}
                                    className="mt-2 break-words"
                                >
                                    {new Date(row.finished_at).toLocaleString(zh ? 'zh-CN' : 'en-US', {
                                        timeZone: 'Asia/Shanghai',
                                    })}{' '}
                                    · {row.group_key} / {row.model_slug} · {row.reason}
                                    {row.attempt ? (zh ? '（复测）' : ' (retry)') : ''}
                                </p>
                            ))}
                        </details>
                    )}
                </>
            )}
            {(error || failed) && (
                <p role="alert" className="text-sm text-red-600">
                    {zh
                        ? '无法读取或保存实测设置，请检查专用账号和服务状态。'
                        : 'Could not load or save settings. Check the account and service.'}
                </p>
            )}
        </section>
    );
}
