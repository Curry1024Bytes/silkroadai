import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Overview } from '@/lib/price-library/schema';
import { checkPublication, endpoint, publishReference } from './publication';

const command = {
    action: 'publish',
    slug: 'claude-fable-5-1',
    currency: 'USD',
    version: 4,
    confirmed: true,
    rates: { 'token::input': 10, 'token::cache_write_1h': 20 },
} as const;
const overview: Overview = {
    version: 5,
    automatic: true,
    autoPublish: false,
    checkedAt: null,
    fetchedAt: null,
    error: null,
    rows: [],
};

const edition = {
    revision: 1,
    action: 'publish',
    active: true,
    content: { currency: command.currency, rates: command.rates },
};
const publication = () => ({
    command,
    previousRevision: 0,
    refresh: vi.fn(async () => overview),
    onPublished: vi.fn(),
});

afterEach(() => vi.unstubAllGlobals());

describe('manual reference publication feedback', () => {
    it('shows the receipt on server confirmation before the refreshed catalog arrives', async () => {
        const post = vi.fn().mockResolvedValue(Response.json({ ok: true }));
        vi.stubGlobal('fetch', post);
        const published = vi.fn();
        const refresh = vi.fn(async () => overview);
        const pending = publishReference({ command, refresh, onPublished: published, previousRevision: 0 }, vi.fn());
        expect(published).not.toHaveBeenCalled();
        await expect(pending).resolves.toEqual({ status: 'published', refreshed: true });
        expect(post).toHaveBeenCalledExactlyOnceWith(
            endpoint,
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify(command),
            }),
        );
        expect(published).toHaveBeenCalledBefore(refresh);
    });

    it('preserves the rejection reason and does not replace the draft with server data', async () => {
        const error = '数据已更新，请重新加载后核对。';
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error }, { status: 409 })));
        const published = vi.fn(),
            refresh = vi.fn();
        await expect(
            publishReference({ command, refresh, onPublished: published, previousRevision: 0 }, vi.fn()),
        ).resolves.toEqual({ status: 'rejected', error });
        expect(published).not.toHaveBeenCalled();
        expect(refresh).not.toHaveBeenCalled();
    });

    it.each([
        [
            'network error',
            async () => {
                throw new TypeError('Failed to fetch');
            },
        ],
        [
            'timeout',
            async () => {
                throw new DOMException('timeout', 'TimeoutError');
            },
        ],
        ['proxy error', async () => new Response('Bad Gateway', { status: 502 })],
        ['unexpected reply', async () => Response.json({})],
    ] as const)('does not report success or retry after a %s', async (_, respond) => {
        const request = vi.fn().mockImplementationOnce(respond).mockRejectedValueOnce(new Error('offline'));
        vi.stubGlobal('fetch', request);
        const draft = publication(),
            checking = vi.fn();
        await expect(publishReference(draft, checking)).resolves.toMatchObject({ status: 'unknown' });
        expect(checking).toHaveBeenCalledOnce();
        expect(request).toHaveBeenCalledTimes(2);
        expect(request).toHaveBeenNthCalledWith(1, endpoint, expect.objectContaining({ method: 'POST' }));
        expect(request).toHaveBeenNthCalledWith(
            2,
            endpoint + '?history=' + command.slug,
            expect.objectContaining({ method: 'GET', cache: 'no-store' }),
        );
        expect(draft.onPublished).not.toHaveBeenCalled();
        expect(draft.refresh).not.toHaveBeenCalled();
    });

    it('recovers a lost receipt only from the matching new manual edition, including every Haiku rate', async () => {
        const rates = {
            'token::input': 1,
            'token::output': 5,
            'token::cache_read': 0.1,
            'token::cache_write': 1.25,
            'token::cache_write_1h': 2,
        };
        const draft = { ...publication(), command: { ...command, slug: 'claude-haiku-4-5-20251001', rates } };
        const request = vi
            .fn()
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))
            .mockResolvedValueOnce(Response.json([{ ...edition, content: { ...edition.content, rates } }]));
        vi.stubGlobal('fetch', request);
        const checking = vi.fn();
        await expect(publishReference(draft, checking)).resolves.toEqual({
            status: 'published',
            verifiedRevision: 1,
            refreshed: true,
        });
        expect(request.mock.calls[1][0]).toBe(endpoint + '?history=claude-haiku-4-5-20251001');
        expect(checking).toHaveBeenCalledBefore(draft.onPublished);
        expect(draft.onPublished).toHaveBeenCalledBefore(draft.refresh);
    });

    it.each([
        { ...edition, active: false },
        { ...edition, action: 'restore:1' },
        { ...edition, revision: 2 },
        { ...edition, content: { ...edition.content, currency: 'CNY' } },
        { ...edition, content: { ...edition.content, rates: { 'token::input': 10 } } },
        { ...edition, content: { ...edition.content, rates: { ...command.rates, 'token::output': 0 } } },
        { ...edition, content: { ...edition.content, rates: { ...command.rates, 'token::input': 1 } } },
    ])('does not claim success or enable retry for a different latest edition %#', async (latest) => {
        const request = vi.fn().mockResolvedValue(Response.json([latest, edition]));
        vi.stubGlobal('fetch', request);
        const draft = publication();
        await expect(checkPublication(draft, 'network')).resolves.toEqual({ status: 'changed' });
        expect(request).toHaveBeenCalledOnce();
        expect(draft.onPublished).not.toHaveBeenCalled();
    });

    it('allows retry on unchanged history, never mistakes pre-existing equal rates for success', async () => {
        const request = vi
            .fn()
            .mockResolvedValueOnce(new Response('blocked', { status: 403 }))
            .mockResolvedValueOnce(Response.json([edition]));
        vi.stubGlobal('fetch', request);
        const draft = { ...publication(), previousRevision: 1 };
        await expect(publishReference(draft, vi.fn())).resolves.toEqual({ status: 'notFound', problem: 403 });
        expect(draft.onPublished).not.toHaveBeenCalled();
        expect(request).toHaveBeenCalledTimes(2);
    });

    it('rechecks history without posting again when status is unknown; invalid history never enables a retry', async () => {
        const request = vi
            .fn()
            .mockResolvedValueOnce(Response.json({}))
            .mockResolvedValueOnce(Response.json([null]))
            .mockResolvedValueOnce(Response.json([], { status: 503 }))
            .mockResolvedValueOnce(Response.json([edition]));
        vi.stubGlobal('fetch', request);
        const draft = { ...publication(), command: { ...command, slug: 'model/foo?x=1' } };
        for (let i = 0; i < 3; i++)
            await expect(checkPublication(draft, 'network')).resolves.toMatchObject({ status: 'unknown' });
        await expect(checkPublication(draft, 'network')).resolves.toMatchObject({ status: 'published' });
        expect(request).toHaveBeenCalledTimes(4);
        for (const [url, init] of request.mock.calls) {
            expect(url).toBe(endpoint + '?history=model%2Ffoo%3Fx%3D1');
            expect(init.method).toBe('GET');
        }
    });

    it('reuses the reviewed version on explicit retry and reconciles a late first commit after a conflict', async () => {
        const request = vi
            .fn()
            .mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
            .mockResolvedValueOnce(Response.json([]))
            .mockResolvedValueOnce(Response.json({ error: 'stale' }, { status: 409 }))
            .mockResolvedValueOnce(Response.json([edition]));
        vi.stubGlobal('fetch', request);
        const draft = publication();
        await expect(publishReference(draft, vi.fn())).resolves.toEqual({ status: 'notFound', problem: 'timeout' });
        expect(request).toHaveBeenCalledTimes(2);
        await expect(publishReference(draft, vi.fn(), true)).resolves.toMatchObject({
            status: 'published',
            verifiedRevision: 1,
        });
        expect(request.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET', 'POST', 'GET']);
        expect(request.mock.calls[2][1].body).toBe(request.mock.calls[0][1].body);
    });

    it.each([
        [
            'failed',
            async (): Promise<never> => {
                throw new Error('catalog unavailable');
            },
        ],
        ['stale', async () => ({ ...overview, version: command.version })],
        ['empty', async (): Promise<undefined> => undefined],
    ] as const)('keeps the successful publication when the subsequent read is %s', async (_, refresh) => {
        const post = vi.fn().mockResolvedValue(Response.json({ ok: true }));
        vi.stubGlobal('fetch', post);
        const published = vi.fn();
        await expect(
            publishReference({ command, refresh, onPublished: published, previousRevision: 0 }, vi.fn()),
        ).resolves.toEqual({
            status: 'published',
            refreshed: false,
        });
        expect(published).toHaveBeenCalledOnce();
        expect(post).toHaveBeenCalledOnce();
    });
});
