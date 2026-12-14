import { ChevronDown, Landmark } from 'lucide-react';
import type { TierPricing } from '@/lib/models/machine-catalog';
import {
    cellName,
    compareCell,
    saleCells,
    savingsLabel,
    sourceName,
    unitName,
    type Reference,
} from '@/lib/price-library/specs';

const amount = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 10 });
export function PlazaReference({
    price,
    reference,
    image,
    en,
    current,
    dynamic,
}: {
    price: TierPricing;
    reference: Reference;
    image: boolean;
    en: boolean;
    current: boolean;
    dynamic: boolean;
}) {
    const cells = saleCells(price, image, dynamic);
    const items = cells.flatMap((cell) => {
        const match = compareCell(cell, reference);
        return match ? [{ cell, ...match }] : [];
    });
    if (!items.length) return null;
    const first = items[0].saving;
    const uniform =
        first != null &&
        items.length === cells.length &&
        items.every((i) => i.saving != null && Math.abs(i.saving - first) < 1e-7);
    const usd = reference.currency === 'USD';
    const sources = [...new Set(items.map((i) => i.source))];
    const reviewed = new Date(reference.reviewedAt).toLocaleString(en ? 'en-US' : 'zh-CN', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    });
    return (
        <details
            open={current}
            className="group/reference border-t border-blue-100 bg-blue-50/45 text-xs text-slate-700"
        >
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 px-4 py-3 font-semibold text-blue-800 sm:px-5 [&::-webkit-details-marker]:hidden">
                <Landmark size={15} aria-hidden />
                {en ? 'Official reference' : '厂商官方参考价'}
                {items.length < cells.length && (
                    <span className="font-normal text-slate-500">
                        {en ? 'Partial coverage' : '部分规格'} · {items.length}/{cells.length}
                    </span>
                )}
                {uniform ? (
                    <span className={first < 0 ? 'text-amber-700' : 'text-emerald-700'}>{savingsLabel(first, en)}</span>
                ) : (
                    items.some((i) => i.saving != null) && (
                        <span className="font-normal text-slate-500">{en ? 'By item' : '逐项对比'}</span>
                    )
                )}
                <ChevronDown
                    size={14}
                    className="ml-auto transition-transform group-open/reference:rotate-180 motion-reduce:transition-none"
                    aria-hidden
                />
            </summary>
            <div className="px-4 pb-3 sm:px-5">
                <div className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
                    {items.map(({ cell, rate, cny, saving, source }) => (
                        <div
                            className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-1 border-t border-blue-100/80 py-2"
                            key={cell.key}
                        >
                            <span className="[overflow-wrap:anywhere]">
                                {cellName(cell, en)} <span className="text-slate-500">/ {unitName(cell.unit, en)}</span>
                            </span>
                            <div className="flex flex-wrap items-baseline gap-1.5 tabular-nums">
                                <b>
                                    {usd ? '$' : '¥'}
                                    {amount(rate)}
                                </b>
                                {usd && cny != null && <span>≈ ¥{amount(cny)}</span>}
                                {!uniform && saving != null && (
                                    <strong className={saving < 0 ? 'text-amber-700' : 'text-emerald-700'}>
                                        {savingsLabel(saving, en)}
                                    </strong>
                                )}
                            </div>
                            {sources.length > 1 && (
                                <span className="w-full text-[11px] text-slate-500">{sourceName(source, en)}</span>
                            )}
                        </div>
                    ))}
                </div>
                <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px] leading-5 text-slate-500">
                    {sources.length === 1 && <span>{sourceName(sources[0], en)}</span>}
                    <span>
                        {en ? 'Checked' : '核对时间'} {reviewed} (UTC+8)
                    </span>
                    {usd && reference.usdCny != null && (
                        <span>
                            {en ? 'Display rate' : '展示汇率'} $1 ≈ ¥{reference.usdCny}
                        </span>
                    )}
                </div>
            </div>
        </details>
    );
}
