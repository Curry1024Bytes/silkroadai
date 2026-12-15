'use client';

import type { ReactNode } from 'react';
import type { PricingModel } from '@newapi/features/pricing/types';
import type { ProbeStats } from '@/lib/models/plaza-types';
import { plazaQuote } from '@/lib/models/plaza-pricing';
import { useLocale } from '@/lib/i18n/client';

const marks: Record<string, [string, string, string]> = {
    p: ['bg-emerald-500', '成功', 'Passed'],
    f: ['bg-rose-500', '失败', 'Failed'],
    m: ['bg-amber-500', '有成功和失败', 'Mixed'],
    '?': ['bg-amber-400', '结果待确认', 'Unconfirmed'],
    '-': ['bg-slate-200 dark:bg-slate-700', '无样本', 'No samples'],
};
function seconds(ms: number | null | undefined) {
    return ms == null ? '—' : `${(ms / 1000).toFixed(2)}s`;
}
function clock(at: number) {
    return new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    }).format(at);
}

function ProbeRow({
    stats,
    asOf,
    label,
    stream,
    children,
}: {
    stats?: ProbeStats;
    asOf: number;
    label?: string;
    stream: boolean;
    children?: ReactNode;
}) {
    const zh = useLocale() === 'zh';
    const count = stats ? stats.passed + stats.failed : 0;
    const rate = stats && count ? `${((stats.passed / count) * 100).toFixed(2)}%` : '—';
    const samples = stats?.disabled
        ? zh
            ? '该分组未开通生图'
            : 'Image generation unavailable in this group'
        : stats
          ? (zh ? `${count} 次已确认` : `${count} confirmed`) +
            (stats.unknown ? (zh ? ` · ${stats.unknown} 次待确认` : ` · ${stats.unknown} pending`) : '')
          : zh
            ? '暂无实测样本'
            : 'No samples yet';
    const elapsed = stats ? Math.max(0, Math.floor((asOf - stats.latest) / 60000)) : 0;
    const time =
        elapsed < 1
            ? zh
                ? '刚刚'
                : 'Just now'
            : elapsed < 60
              ? zh
                  ? `${elapsed} 分钟前`
                  : `${elapsed}m ago`
              : zh
                ? `${Math.floor(elapsed / 60)} 小时前`
                : `${Math.floor(elapsed / 60)}h ago`;
    return (
        <div className="min-w-0 space-y-2">
            {label && <p className="text-sm font-medium break-words">{label}</p>}
            <div className="flex items-center gap-3">
                <dl className="flex flex-1 flex-wrap gap-x-5 gap-y-2 text-[11px] tabular-nums">
                    <div>
                        <dt className="text-muted-foreground">{zh ? '可用率' : 'Availability'}</dt>
                        <dd className="font-mono text-sm font-semibold">{rate}</dd>
                    </div>
                    <div>
                        <dt className="text-muted-foreground">
                            {stream ? (zh ? '首字延迟' : 'First token') : zh ? '平均耗时' : 'Duration'}
                        </dt>
                        <dd className="font-mono text-sm font-semibold">
                            {seconds(stream ? stats?.ttftMs : stats?.durationMs)}
                        </dd>
                    </div>
                    {stream && (
                        <div>
                            <dt className="text-muted-foreground">{zh ? '输出速度' : 'Speed'}</dt>
                            <dd className="font-mono text-sm font-semibold">
                                {stats?.tps == null ? '—' : `${stats.tps} t/s`}
                            </dd>
                        </div>
                    )}
                </dl>
                {children}
            </div>
            <div className="flex gap-[3px]" role="img" aria-label={`${samples} · ${rate}`}>
                {Array.from(stats?.hours ?? '-'.repeat(24), (flag, i) => {
                    const [color, cn, en] = marks[flag] ?? marks['-'];
                    return (
                        <span
                            key={i}
                            title={`${clock(asOf - (24 - i) * 3600000)}–${clock(asOf - (23 - i) * 3600000)} UTC+8 · ${zh ? cn : en}`}
                            className={`h-2 min-w-0 flex-1 rounded-sm motion-safe:transition-opacity hover:opacity-70 ${color}`}
                        />
                    );
                })}
            </div>
            <div className="text-muted-foreground flex flex-wrap justify-between gap-1 text-[11px]">
                <span>{samples}</span>
                {stats && (
                    <time dateTime={new Date(stats.latest).toISOString()}>
                        {zh ? '最近检测 ' : 'Last check '}
                        {time}
                    </time>
                )}
            </div>
        </div>
    );
}

export function PlazaProbes({
    model,
    selectedGroup,
    view,
    children,
}: {
    model: PricingModel;
    selectedGroup?: string;
    view: 'card' | 'overview' | 'details';
    children?: ReactNode;
}) {
    const zh = useLocale() === 'zh';
    const tariff = model.portal;
    const probes = tariff?.probes;
    if (!tariff || !probes) return null;
    const selected = plazaQuote(model, selectedGroup)?.tier;
    const groups =
        view === 'details'
            ? tariff.tiers
                  .filter((t) => Object.hasOwn(tariff.pricesByTier, t.key))
                  .sort((a, b) => Number(b.key === selected?.key) - Number(a.key === selected?.key))
            : selected
              ? [selected]
              : [];
    const stream = tariff.type !== 'image-gen' && tariff.type !== 'embedding';
    return (
        <section className={view === 'card' ? 'w-full space-y-2 border-t pt-3' : 'space-y-4 rounded-2xl border p-4'}>
            <div className="flex flex-wrap items-center justify-between gap-1 text-xs font-medium text-muted-foreground">
                <span>{zh ? '平台实测 · 最近 24 小时' : 'Platform checks · Last 24 hours'}</span>
                <span>
                    {probes.paused
                        ? zh
                            ? '已暂停'
                            : 'Paused'
                        : tariff.type === 'image-gen'
                          ? zh
                              ? '每 6 小时'
                              : 'Every 6h'
                          : zh
                            ? '每小时'
                            : 'Hourly'}
                </span>
            </div>
            {groups.map((tier) => (
                <ProbeRow
                    key={tier.key}
                    label={view === 'card' ? undefined : tier.label}
                    stream={stream}
                    stats={probes.groups[tier.key]}
                    asOf={probes.asOf}
                >
                    {children}
                </ProbeRow>
            ))}
            {!groups.length && children}
            {view === 'details' && (
                <p className="text-xs leading-5 text-muted-foreground">
                    {zh
                        ? '每格代表一小时，按北京时间从左到右排列。绿色表示成功，红色表示失败，黄色表示部分失败或结果待确认，灰色表示无样本。可用率仅统计结果已确认的平台请求，耗时和速度仅统计成功样本。'
                        : 'Each bar covers one hour (UTC+8). Green means success, red failure, amber mixed or pending, and grey no data. Availability uses confirmed probes only. Timing uses successful probes.'}
                </p>
            )}
        </section>
    );
}
