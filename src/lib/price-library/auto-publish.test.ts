import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserCatalog } from '@/lib/models/catalog-browser-types';
import type { TieredPricingDetails } from '@/lib/admin/pricing-publish-types';
import { reviewRows } from './review';
import type { Candidate, Edition } from './schema';
import { execute, refresh, ReviewError } from './store';

const db = vi.hoisted(() => ({
    feed: vi.fn(),
    read: vi.fn(),
    update: vi.fn(),
    insert: vi.fn(),
    catalog: vi.fn(),
    fetch: vi.fn(),
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        displayPriceFeed: { upsert: db.feed },
        $queryRaw: db.read,
        $transaction: (run: (tx: unknown) => Promise<void>) =>
            run({
                displayPriceFeed: { updateMany: db.update },
                displayPriceEdition: { createMany: db.insert },
            }),
    },
}));
vi.mock('@/lib/models/catalog-browser', () => ({ loadBrowserCatalog: db.catalog }));
vi.mock('./sources', () => ({ fetchCandidates: db.fetch }));
const slug = 'gpt-5.5';
const price = { input_cny_per_1m: 1, output_cny_per_1m: 2, per_image_cny: null };
const catalog: BrowserCatalog = {
    tiers: [{ key: 'one', label: 'one', isDefault: true }],
    models: [{ slug, pricesByTier: { one: price } }],
};
const input = { 'token::input': 5 };
const rates = { ...input, 'token::output': 30 };
const full: Candidate = { slug, base: rates, dev: rates, unsupported: false, metadata: { context_length: 5000 } };
const partial: Candidate = { ...full, dev: input };
const state = { version: 7, automatic: true, auto_publish: true, checked_at: null, snapshot: [full] };
const time = '2026-12-14T00:00:00.000Z';
const old: Edition = {
    revision: 1,
    active: true,
    action: 'auto-partial',
    createdAt: time,
    content: {
        currency: 'USD',
        rates: input,
        sources: { 'token::input': 'both' },
        metadata: {},
        reviewedAt: time,
        fetchedAt: time,
    },
};
const review = (candidate: Candidate, models = catalog, fresh = true) =>
    reviewRows(models, [candidate], new Map(), fresh)[0];
beforeEach(() => {
    vi.resetAllMocks();
    db.feed.mockResolvedValue(state);
    db.catalog.mockResolvedValue(catalog);
    db.fetch.mockResolvedValue([full]);
    db.read.mockResolvedValue([]);
    db.update.mockResolvedValue({ count: 1 });
});

describe('initial reference price eligibility', () => {
    it('allows only exact agreements within the sale specification, including a real zero', () => {
        expect(review(full).autoRates).toEqual(rates);
        expect(review(partial).autoRates).toEqual(input);
        expect(
            review({ ...partial, base: { 'token::input': 0 }, dev: { 'token::input': 0, 'token:> 100:output': 9 } })
                .autoRates,
        ).toEqual({ 'token::input': 0 });
        expect(review({ ...full, dev: { 'token:> 100:input': 5 } }).autoRates).toEqual({});
        expect(review({ ...full, base: { ...rates, 'token::cache_write_1h': 12 } }).autoRates).toEqual(rates);
    });
    it('excludes the entire model for conflicts, local data, unsupported rules or stale snapshots', () => {
        for (const row of [
            review({ ...full, dev: { ...input, 'token::output': 31 } }),
            review({ ...full, base: { ...rates, 'token::cache_read': 1 }, dev: { ...rates, 'token::cache_read': 2 } }),
            review({ ...full, unsupported: true }),
            review(full, catalog, false),
            review(full, { ...catalog, models: [{ ...catalog.models[0], hasLocalReference: true }] }),
            review(full, {
                ...catalog,
                models: [{ ...catalog.models[0], breakdownByTier: { one: { base: price, dynamic: false } } }],
            }),
        ]) {
            expect(row.autoRates).toEqual({});
            expect(row.batch).toBe(false);
        }
    });
    it('distinguishes a fixed expression from actual request-dependent prices in another group', () => {
        const details: TieredPricingDetails = {
            version: 1,
            mode: 'tiered_token',
            unit: 'cny_per_million_tokens',
            semantics: 'whole_request',
            tiers: [
                {
                    name: 'standard',
                    min_input_tokens: null,
                    max_input_tokens: null,
                    min_inclusive: false,
                    max_inclusive: false,
                    rates: { input: 1, output: 2, cache_read: null, cache_write: null, cache_write_1h: null },
                },
            ],
        };
        const models: BrowserCatalog = {
            tiers: [...catalog.tiers, { key: 'two', label: 'two', isDefault: false }],
            models: [
                {
                    slug,
                    pricesByTier: { one: price, two: { ...price, billing_details: details } },
                    breakdownByTier: { two: { dynamic: true } },
                },
            ],
        };
        expect(review(full, models).autoRates).toEqual(rates);
        details.request_multipliers = [{ source: 'param', path: 'mode', equals: 'fast', multiplier: 2 }];
        expect(review(full, models).autoRates).toEqual({});
        models.models[0].pricesByTier.two = price;
        expect(review(full, models).autoRates).toEqual({});
    });
    it('flags a newly matched item for review instead of silently expanding a partial edition', () => {
        expect(reviewRows(catalog, [full], new Map([[slug, old]]), true)[0]).toMatchObject({
            changed: true,
            batch: false,
            autoRates: {},
        });
    });
});

it('commits at most one manual edition if a retry and the original both read the same version', async () => {
    const cmd = { action: 'publish', slug, version: 7, confirmed: true, currency: 'USD', rates } as const;
    db.update.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const attempts = await Promise.allSettled([execute(cmd, 'operator'), execute(cmd, 'operator')]);
    expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find((r) => r.status === 'rejected')?.reason).toBeInstanceOf(ReviewError);
    expect(db.update).toHaveBeenCalledTimes(2);
    for (const [args] of db.update.mock.calls)
        expect(args).toMatchObject({ where: { version: 7 }, data: { version: { increment: 1 } } });
    expect(db.insert).toHaveBeenCalledOnce();
    expect(db.insert.mock.calls[0][0].data).toMatchObject([
        { slug, revision: 1, action: 'publish', content: { rates } },
    ]);
});

describe('automatic publication transaction', () => {
    it('saves the opt-in without publishing, and checks only when the switch is disabled', async () => {
        await execute({ action: 'settings', version: 7, automatic: true, autoPublish: true }, 'operator');
        expect(db.update.mock.calls[0][0].data).toMatchObject({ auto_publish: true, automatic: true });
        expect(db.update.mock.calls[0][0].data).not.toHaveProperty('usd_cny');
        expect(db.fetch).not.toHaveBeenCalled();
        db.feed.mockResolvedValue({ ...state, auto_publish: false });
        await expect(refresh()).resolves.toEqual({ published: 0, failed: false });
        expect(db.insert).not.toHaveBeenCalled();
        expect(db.read).not.toHaveBeenCalled();
    });
    it('saves full and partial initial agreements in one refresh without single-source prices or metadata', async () => {
        const second = 'gpt-5.4';
        db.catalog.mockResolvedValue({
            ...catalog,
            models: [...catalog.models, { ...catalog.models[0], slug: second }],
        });
        db.fetch.mockResolvedValue([full, { ...partial, slug: second }]);
        await expect(refresh()).resolves.toEqual({ published: 2, failed: false });
        expect(db.update.mock.calls[0][0].where.version).toBe(7);
        expect(db.insert).toHaveBeenCalledTimes(1);
        const [a, b] = db.insert.mock.calls[0][0].data;
        expect(a).toMatchObject({
            slug,
            actor: 'system:display-prices',
            action: 'auto',
            revision: 1,
            active: true,
            content: { currency: 'USD', rates },
        });
        expect(b).toMatchObject({ slug: second, action: 'auto-partial', revision: 1, active: true });
        expect(b.content).toEqual({
            rates: input,
            sources: { 'token::input': 'both' },
            currency: 'USD',
            metadata: {},
            fetchedAt: db.update.mock.calls[0][0].data.fetched_at.toISOString(),
            reviewedAt: a.content.reviewedAt,
        });
    });
    it('keeps the daily schedule independent and records the operator for a manual refresh', async () => {
        db.feed.mockResolvedValue({ ...state, automatic: false });
        await refresh();
        expect(db.fetch).not.toHaveBeenCalled();
        await execute({ action: 'refresh', version: 7 }, 'operator');
        expect(db.insert.mock.calls[0][0].data[0].actor).toBe('operator');
    });
    it.each([true, false])('does not reprice or restore a model with prior history (active=%s)', async (active) => {
        db.read.mockResolvedValue([{ ...old, slug, active, created_at: new Date(time) }]);
        db.fetch.mockResolvedValue([{ ...full, base: { 'token::input': 9 }, dev: { 'token::input': 9 } }]);
        await refresh();
        expect(db.insert).not.toHaveBeenCalled();
    });
    it('never publishes from the previous snapshot on a feed failure', async () => {
        db.fetch.mockRejectedValue(new Error('offline'));
        await expect(refresh(7)).resolves.toEqual({ published: 0, failed: true });
        expect(db.update.mock.calls[0][0].data).not.toHaveProperty('snapshot');
        expect(db.insert).not.toHaveBeenCalled();
    });
    it('rejects stale settings or a competing withdrawal before creating editions', async () => {
        db.update.mockResolvedValue({ count: 0 });
        await expect(refresh(7)).rejects.toBeInstanceOf(ReviewError);
        expect(db.insert).not.toHaveBeenCalled();
    });
});
