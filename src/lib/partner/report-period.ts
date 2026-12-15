import { getBizDayStartUTC, toBizDateStr } from '@/lib/time/biz-day';

export const periods = ['today', 'yesterday', 'week', 'month', '30d', 'all', 'custom'] as const;
export type Period = (typeof periods)[number];
export type ReportQuery = Record<string, string | string[] | undefined>;
export type ReportRange = { period: Period; from: string; to: string; start: Date | null; end: Date | null };
const DAY = 86_400_000;

function parseDay(value: unknown) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return null;
    const day = new Date(`${value}T00:00:00+08:00`);
    return Number.isFinite(day.getTime()) && toBizDateStr(day) === value ? day : null;
}

/** Inclusive Beijing dates in the UI, half-open UTC interval in the ledger. */
export function reportRange(query: ReportQuery, fallback: Period, now = new Date()): ReportRange | null {
    const period = periods.find((p) => p === (query.period ?? fallback));
    if (!period) return null;
    if (period === 'all') return { period, from: '', to: '', start: null, end: null };
    const today = getBizDayStartUTC(now);
    const to = period === 'yesterday' ? new Date(+today - DAY) : period === 'custom' ? parseDay(query.to) : today;
    if (!to) return null;
    const start =
        period === 'custom'
            ? parseDay(query.from)
            : period === 'month'
              ? parseDay(`${toBizDateStr(today).slice(0, 7)}-01`)
              : new Date(+to - (period === 'week' ? 6 : period === '30d' ? 29 : 0) * DAY);
    if (!start || start > to || +to - +start > 3660 * DAY) return null;
    return { period, from: toBizDateStr(start), to: toBizDateStr(to), start, end: new Date(+to + DAY) };
}

export function reportLink(path: string, range: ReportRange, extra: Record<string, string> = {}) {
    const params = new URLSearchParams({ period: range.period });
    if (range.period === 'custom') {
        params.set('from', range.from);
        params.set('to', range.to);
    }
    for (const [key, value] of Object.entries(extra)) if (value) params.set(key, value);
    return `${path}?${params}`;
}

export function trendInterval(range: ReportRange): 'day' | 'hour' | 'month' {
    if (!range.start || !range.end || +range.end - +range.start > 92 * DAY) return 'month';
    return range.from === range.to ? 'hour' : 'day';
}
