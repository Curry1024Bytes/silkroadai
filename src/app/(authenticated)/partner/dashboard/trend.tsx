'use client';
import { useId } from 'react';
import {
    Area,
    CartesianGrid,
    ComposedChart,
    Line,
    ReferenceLine,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from 'recharts';
import type { Locale } from '@/lib/locale';
import { reportMessages } from '@/lib/i18n/messages/partner-reports';

type Point = { label: string; spend: number; profit: number; cost: number };
const series = [
    { key: 'spend', color: '#375ac4' },
    { key: 'cost', color: '#8a5d27' },
    { key: 'profit', color: '#007c68' },
] as const;

export function PartnerTrend({
    points,
    locale,
    unit,
}: {
    points: Point[];
    locale: Locale;
    unit: 'day' | 'hour' | 'month';
}) {
    const id = useId().replace(/:/g, '');
    const t = reportMessages[locale];
    const short = (label: string) =>
        unit === 'day' ? label.slice(5).replace('-', '/') : unit === 'hour' ? label.slice(-5) : label;
    const money = (n: number) =>
        `¥${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 8 })}`;
    return (
        <>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-medium text-portal-muted">
                {series.map(({ key, color }) => (
                    <span key={key} className="inline-flex items-center gap-1.5">
                        <span
                            aria-hidden
                            className="h-0 w-4 border-t-2"
                            style={{ borderColor: color, borderStyle: key === 'cost' ? 'dashed' : 'solid' }}
                        />
                        {t[key]}
                    </span>
                ))}
            </div>
            <div className="h-60 w-full min-w-0" role="group" aria-label={t.trend}>
                <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                    <ComposedChart data={points} margin={{ top: 16, right: 18, bottom: 4, left: 0 }}>
                        <defs>
                            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stopColor="#375ac4" stopOpacity={0.13} />
                                <stop offset="100%" stopColor="#375ac4" stopOpacity={0.01} />
                            </linearGradient>
                        </defs>
                        <CartesianGrid vertical={false} stroke="#e6eaf1" strokeDasharray="3 4" />
                        <XAxis
                            dataKey="label"
                            tickFormatter={short}
                            tick={{ fontSize: 11, fill: '#64748b' }}
                            axisLine={false}
                            tickLine={false}
                            minTickGap={20}
                            tickMargin={10}
                        />
                        <YAxis
                            width={64}
                            tickFormatter={(v: number) =>
                                `¥${v.toLocaleString('en-US', { notation: 'compact', maximumSignificantDigits: 3 })}`
                            }
                            tick={{ fontSize: 11, fill: '#64748b' }}
                            axisLine={false}
                            tickLine={false}
                        />
                        <ReferenceLine y={0} stroke="#cbd5e1" />
                        <Tooltip
                            isAnimationActive={false}
                            contentStyle={{ borderRadius: 12, borderColor: '#e2e8f0', fontSize: 13 }}
                            formatter={(value) => money(Number(value))}
                        />
                        <Area
                            type="linear"
                            dataKey="spend"
                            name={t.spend}
                            stroke={series[0].color}
                            strokeWidth={2.2}
                            fill={`url(#${id})`}
                            isAnimationActive={false}
                            dot={points.length < 10}
                        />
                        <Line
                            dataKey="cost"
                            name={t.cost}
                            stroke={series[1].color}
                            strokeDasharray="5 4"
                            strokeWidth={2}
                            dot={points.length === 1}
                            isAnimationActive={false}
                        />
                        <Line
                            dataKey="profit"
                            name={t.profit}
                            stroke={series[2].color}
                            strokeWidth={2.5}
                            dot={points.length < 10}
                            isAnimationActive={false}
                        />
                    </ComposedChart>
                </ResponsiveContainer>
            </div>
            <details className="text-xs text-portal-muted">
                <summary className="w-fit cursor-pointer py-1">{t.table}</summary>
                <div className="max-h-64 overflow-auto">
                    <table className="partner-table">
                        <thead>
                            <tr>
                                <th>{t.time}</th>
                                {series.map(({ key }) => (
                                    <th key={key}>{t[key]}</th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {points.map((row) => (
                                <tr key={row.label}>
                                    <td>{row.label}</td>
                                    {series.map(({ key }) => (
                                        <td key={key}>{money(row[key])}</td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </details>
        </>
    );
}
