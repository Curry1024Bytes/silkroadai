import { describe, it, expect, vi, afterEach } from 'vitest';
import type { BrowserCatalog } from '@/lib/models/catalog-browser-types';
import { reviewRows, suggested } from './review';
import { readSources, fetchCandidates } from './sources';
import { saleCells, compareCell, savingsLabel, type Reference } from './specs';
import { command, type Edition } from './schema';
const slug = 'gpt-5.6';
const base = (expr = 'tier("standard", p * 5 + c * 30)') => ({
    success: true,
    data: { billing_expr: { [slug]: expr }, billing_mode: { [slug]: 'tiered_expr' } },
});
const dev = (cost: unknown = { input: 5, output: 30 }) => ({
    openai: {
        models: {
            [slug]: {
                id: slug,
                cost,
                tool_call: true,
                limit: { context: 40000 },
                modalities: { input: ['image', 'text', 'random'] },
            },
        },
    },
});
const price = { input_cny_per_1m: 1, output_cny_per_1m: 8, per_image_cny: null };
const catalog: BrowserCatalog = {
    tiers: [{ key: 'one', label: 'one', isDefault: true }],
    models: [{ slug, pricesByTier: { one: price } }],
};
const published: Edition = {
    revision: 1,
    active: true,
    createdAt: '2026-12-14T00:00:00.000Z',
    action: 'publish',
    content: {
        currency: 'USD',
        rates: { 'token::input': 4 },
        sources: { 'token::input': 'manual' },
        fetchedAt: null,
        metadata: {},
        reviewedAt: '2026-12-14T00:00:00.000Z',
    },
};
const row = (b = base(), d = dev(), current?: Edition, fresh = true) =>
    reviewRows(catalog, readSources([slug], b, d), new Map(current ? [[slug, current]] : []), fresh)[0];
afterEach(() => vi.unstubAllGlobals());
describe('display-only price feeds', () => {
    it('requires a complete first match and never batch overwrites or revives a publication', () => {
        expect(row()).toMatchObject({
            batch: true,
            status: 'full',
            candidate: {
                metadata: { context_length: 40000, capabilities: ['tools'], input_modalities: ['text', 'image'] },
            },
        });
        expect(row(base(), dev(), published)).toMatchObject({ changed: true, batch: false });
        expect(row(base(), dev(), { ...published, active: false }).batch).toBe(false);
        expect(row(base(), dev(), undefined, false).batch).toBe(false);
    });
    it('keeps conflicts and inferred long cache writes out of the default draft', () => {
        const r = row(base('tier("standard", p * 5 + c * 30 + cc12h * 12.5)'), dev({ input: 6, output: 30 }));
        expect(r.status).toBe('conflict');
        expect(r.batch).toBe(false);
        expect(suggested(r)).toEqual({ 'token::output': 30 });
        expect(r.candidate.base['token::cache_write_12h']).toBe(12.5);
        expect(row(base('tier("standard", p * 5 + c * 30 + cc1h * 10)')).batch).toBe(false);
    });
    it('matches the actual threshold, rejecting legacy threshold guesses and different boundaries', () => {
        const b = base('len <= 272000 ? tier("short", p * 5 + c * 30) : tier("long", p * 10 + c * 45)');
        const cost = { input: 5, output: 30, context_over_200k: { input: 10, output: 45 } };
        const d = dev({ ...cost, tiers: [{ tier: { type: 'context', size: 272000 }, input: 10, output: 45 }] });
        const c = readSources([slug], b, d)[0];
        expect(c.dev).toEqual(c.base);
        expect(Object.values(c.dev)).toContain(45);
        expect(readSources([slug], b, dev(cost))[0]).toMatchObject({ unsupported: true, dev: {} });
        expect(row(b, d)).toMatchObject({ batch: false, status: 'missing' });
    });
    it('does not take a reseller, unsupported expression or unexpected payload as a vendor price', () => {
        const d = dev();
        const result = readSources([slug], base('evil()'), {
            openai: { models: { other: {} } },
            reseller: d.openai,
        })[0];
        expect(result).toMatchObject({ unsupported: true, base: {}, dev: {}, metadata: {} });
        expect(() => readSources([slug], {}, d)).toThrow();
    });
    it('limits requests to public endpoints with no credentials or redirects, and rejects a large response', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(Response.json(base()))
            .mockResolvedValueOnce(Response.json(dev()));
        vi.stubGlobal('fetch', fetchMock);
        expect(await fetchCandidates([slug])).toHaveLength(1);
        for (const [url, options] of fetchMock.mock.calls) {
            expect(new URL(url).host).toMatch(/^(models\.dev|basellm\.github\.io)$/);
            expect(options).toMatchObject({ redirect: 'error', headers: { Accept: 'application/json' } });
            expect(options.headers.Authorization).toBeUndefined();
        }
        fetchMock
            .mockResolvedValueOnce(Response.json(base(), { headers: { 'content-length': '999999999' } }))
            .mockResolvedValueOnce(Response.json(dev()));
        await expect(fetchCandidates([slug])).rejects.toThrow();
    });
    it('rejects unconfirmed, negative or over-precision settings and billing payloads', () => {
        const cmd = { action: 'publish', version: 0, currency: 'USD', slug, rates: { 'token::input': 1 } };
        expect(command.safeParse(cmd).success).toBe(false);
        expect(command.safeParse({ ...cmd, confirmed: true, rates: { 'token::input': -1 } }).success).toBe(false);
        expect(command.safeParse({ ...cmd, confirmed: true, groupRatio: 1 }).success).toBe(false);
        expect(
            command.safeParse({ action: 'settings', version: 2, usdCny: 0.123456789, automatic: true }).success,
        ).toBe(false);
    });
});
describe('exact group comparisons', () => {
    it('separates image, component, video token, reference video and per-second cells', () => {
        const media = {
            version: 1,
            mode: 'media',
            unit: 'cny_per_second',
            default_price: null,
            resolution_prices: { '720p': 1 },
            reference_video_prices: { '720p': 2 },
        } as const;
        const bySecond = saleCells({ ...price, billing_details: media }, false);
        const video = saleCells(
            {
                ...price,
                billing_details: {
                    version: 1,
                    mode: 'video_token',
                    unit: 'cny_per_million_tokens',
                    cells: [{ resolution: '720p', video_input: 'video', price: 5 }],
                },
            },
            false,
        );
        const image = saleCells({ ...price, per_image_cny: 2 }, true);
        const component = saleCells(
            {
                ...price,
                billing_details: {
                    version: 1,
                    mode: 'component_token',
                    unit: 'cny_per_million_tokens',
                    rates: { input: 1, output: 1, image_input: 2, image_cache_read: null, cache_read: null },
                },
            },
            true,
        );
        const all = [...bySecond, ...video, ...image, ...component, ...saleCells(price, false)];
        expect(new Set(all.map((c) => c.key)).size).toBe(9);
        expect(
            reviewRows(
                {
                    ...catalog,
                    models: [{ ...catalog.models[0], breakdownByTier: { one: { base: price, dynamic: false } } }],
                },
                readSources([slug], base(), dev()),
                new Map(),
                true,
            )[0],
        ).toMatchObject({ batch: false, existing: true, status: 'local' });
    });
    it('never invents a conversion, dynamic discount, divide-by-zero or unmatched amount', () => {
        const ref: Reference = published.content;
        const [input, output] = saleCells(price, false);
        expect(compareCell(input, ref)).toMatchObject({ rate: 4, saving: 75 });
        expect(compareCell(output, ref)).toBeNull();
        expect(compareCell(input, { ...ref, currency: 'CNY' })?.saving).toBe(75);
        expect(command.safeParse({ action: 'settings', version: 2, automatic: true, usdCny: 7 }).success).toBe(false);
        expect(
            command.safeParse({
                action: 'publish',
                slug,
                version: 2,
                currency: 'CNY',
                rates: ref.rates,
                confirmed: true,
            }).success,
        ).toBe(false);
        expect(compareCell({ ...input, dynamic: true }, { ...ref, currency: 'CNY' })?.saving).toBeNull();
        expect(compareCell(input, { ...ref, currency: 'CNY', rates: { [input.key]: 0 } })?.saving).toBeNull();
        expect(savingsLabel(-10)).toBe('高 10%');
    });
});
