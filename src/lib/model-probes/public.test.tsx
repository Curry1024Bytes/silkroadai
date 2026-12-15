import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PricingModel } from '@newapi/features/pricing/types';
import { PlazaProbes } from '@/app/models/plaza-probes';
import { attachProbeStats } from './public';
vi.mock('@/lib/db', () => ({ prisma: {} }));
const now = new Date('2026-12-15T00:00:00Z');
function model(): PricingModel {
    return {
        id: 1,
        model_name: 'test',
        enable_groups: ['a', 'b'],
        portal: {
            type: 'chat',
            tiers: [
                { key: 'a', isDefault: true, label: '标准组' },
                { key: 'b', isDefault: false, label: '低价组' },
            ],
            pricesByTier: { a: null, b: null },
        },
    };
}
const point = {
    slug: 'test',
    tier: 'a',
    bucket: 23,
    passed: 1,
    failed: 0,
    unknown: 1,
    latest: now,
    ttft: 100,
    ttftCount: 1,
    speed: 12,
    speedCount: 1,
    duration: 400,
    durationCount: 1,
};
describe('plaza platform stats', () => {
    it('passes plain group objects to the React client with and without probe results', () => {
        for (const rows of [[], [point]]) {
            const row = model();
            attachProbeStats([row], rows, now, false);
            expect(Object.getPrototypeOf(row.portal!.probes!.groups)).toBe(Object.prototype);
        }
    });

    it('switches with the exact tariff and shows confirmed zeros separately from missing history', () => {
        const row = model();
        attachProbeStats(
            [row],
            [
                point,
                { ...point, tier: 'b', passed: 0, failed: 1, ttftCount: 0, speedCount: 0 },
                { ...point, tier: 'hidden' },
            ],
            now,
            false,
        );
        expect(Object.keys(row.portal!.probes!.groups)).toEqual(['a', 'b']);
        expect(row.portal!.probes!.groups.a.hours).toBe('-'.repeat(23) + '?');
        const card = renderToStaticMarkup(<PlazaProbes model={row} view="card" />);
        expect(card).toContain('100.00%');
        expect(card).toContain('100ms');
        expect(card).toContain('12.0t/s');
        const other = renderToStaticMarkup(<PlazaProbes model={row} view="card" selectedGroup="b" />);
        expect(other).toContain('0.00%');
        expect(other).not.toContain('100.00%');
        expect(other).not.toContain('12 t/s');
        expect(other).toContain('模型表现 · 最近 24 小时');
        const details = renderToStaticMarkup(<PlazaProbes model={row} view="details" selectedGroup="b" />);
        expect(details.indexOf('低价组')).toBeLessThan(details.indexOf('标准组'));
        attachProbeStats([row], [], now, false);
        expect(renderToStaticMarkup(<PlazaProbes model={row} view="card" />)).not.toContain('0.00%');
    });
    it('shows duration for images and excludes audio/video', () => {
        const row = model();
        row.portal!.type = 'image-gen';
        attachProbeStats([row], [point], now, false);
        const card = renderToStaticMarkup(<PlazaProbes model={row} view="card" />);
        expect(card).toContain('400ms');
        expect(card).not.toContain('12.0t/s');
        const video = model();
        video.portal!.type = 'video';
        attachProbeStats([video], [point], now, false);
        expect(video.portal!.probes).toBeUndefined();
    });
});
