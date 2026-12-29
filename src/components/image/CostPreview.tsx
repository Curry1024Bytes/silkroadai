'use client';

/**
 * CostPreview (PR-T2) — show estimated cost vs current balance.
 *
 * SWRs /api/portal/balance/quota with a 30s refresh window. After a
 * successful generate, the studio orchestrator calls `mutate()` on
 * the same key so the preview reflects the new balance immediately.
 *
 * Surfaces:
 *   - "本次约 $X.XX (余额 $Y.YY)"               normal case
 *   - "本次约 $X.XX (余额 $Y.YY · 余额不足)"     cost > balance, gold link to /pay
 *   - "本次约 $X.XX (余额读取失败)"               quota endpoint 5xx
 */
import { estimateImageCost } from '@/lib/image-gen/models';
import { formatSignedCny } from '@/lib/format/number';
import Link from 'next/link';
import useSWR from 'swr';
import type { QuotaSnapshotJson } from './types';
import { useMessages } from '@/lib/i18n/client';
import { imageMessages } from '@/lib/i18n/messages/image';

const QUOTA_KEY = '/api/portal/balance/quota';

async function fetchJson<T>(url: string): Promise<T> {
    const r = await fetch(url, { credentials: 'same-origin' });
    if (!r.ok) throw new Error(`${r.status}`);
    return (await r.json()) as T;
}

interface Props {
    /** Per-image USD price for the currently selected model. */
    pricePerImageUsd: number;
    /** Currently selected count. */
    count: number;
}

export function CostPreview({ pricePerImageUsd, count }: Props) {
    const m = useMessages(imageMessages).cost;
    const { data, error } = useSWR<QuotaSnapshotJson>(QUOTA_KEY, fetchJson, {
        refreshInterval: 30_000,
        revalidateOnFocus: true,
    });

    const costCny = estimateImageCost(pricePerImageUsd, count);
    const remainCny = data?.remain_cny;
    const insufficient = typeof remainCny === 'number' && remainCny < costCny;

    return (
        <p className="m-0 text-xs text-minor-ink tabular-nums leading-tight">
            <span>
                {m.approx} <span className="text-navy font-medium">{formatSignedCny(costCny, { perCall: true })}</span>
            </span>
            {' · '}
            {error ? (
                <span className="text-status-error-text">{m.balanceFailed}</span>
            ) : remainCny === undefined ? (
                <span className="text-minor-ink">{m.loadingBalance}</span>
            ) : (
                <>
                    <span>
                        {m.balance} {formatSignedCny(remainCny, { perCall: true })}
                    </span>
                    {insufficient ? (
                        <>
                            <span className="text-status-error-text font-medium">{m.insufficient}</span>{' '}
                            <Link
                                href="/pay"
                                className="text-brand-accent font-medium hover:underline whitespace-nowrap"
                            >
                                {m.topUp}
                            </Link>
                        </>
                    ) : null}
                </>
            )}
        </p>
    );
}

/** Hook variant for orchestrator to read the same SWR cache (e.g. to
 *  decide whether to disable the generate button). Keeps a single
 *  request in-flight regardless of how many components observe it. */
export function useQuotaSnapshot() {
    return useSWR<QuotaSnapshotJson>(QUOTA_KEY, fetchJson, {
        refreshInterval: 30_000,
        revalidateOnFocus: true,
    });
}

export const QUOTA_SWR_KEY = QUOTA_KEY;
