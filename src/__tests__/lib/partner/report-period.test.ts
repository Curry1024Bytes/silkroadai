import { describe, expect, it } from 'vitest';
import { reportRange, reportLink, trendInterval } from '@/lib/partner/report-period';

const now = new Date('2026-12-31T16:00:01.000Z');

describe('partner report periods', () => {
    it('includes both Beijing boundary dates across a year change', () => {
        const week = reportRange({}, 'week', now)!;
        expect(week).toMatchObject({
            from: '2026-12-26',
            to: '2027-01-01',
            start: new Date('2026-12-25T16:00:00Z'),
            end: new Date('2027-01-01T16:00:00Z'),
        });
        expect(reportRange({ period: 'month' }, 'week', now)?.from).toBe('2027-01-01');
        expect(reportRange({ period: 'yesterday' }, 'week', now)?.from).toBe('2026-12-31');
        expect(trendInterval(week)).toBe('day');
        expect(trendInterval(reportRange({}, 'today', now)!)).toBe('hour');
        expect(trendInterval(reportRange({}, 'all', now)!)).toBe('month');
    });
    it('rejects invalid ranges rather than silently querying all time', () => {
        for (const query of [
            { period: 'other' },
            { period: 'custom', from: '2026-02-29', to: '2026-03-01' },
            { period: 'custom', from: '2026-03-01', to: '2026-02-01' },
            { period: 'custom', from: '2026-10-01' },
        ])
            expect(reportRange(query, 'all', now)).toBeNull();
    });
    it('keeps custom filters while switching sort order', () => {
        const range = reportRange({ period: 'custom', from: '2026-11-01', to: '2026-11-30' }, 'all', now)!;
        expect(reportLink('/partner/customers', range, { sort: 'profit', q: 'a+b' })).toBe(
            '/partner/customers?period=custom&from=2026-11-01&to=2026-11-30&sort=profit&q=a%2Bb',
        );
    });
});
