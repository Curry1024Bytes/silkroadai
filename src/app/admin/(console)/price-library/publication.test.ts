import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Overview } from '@/lib/price-library/schema';
import { endpoint, publishReference } from './publication';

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

afterEach(() => vi.unstubAllGlobals());

describe('manual reference publication feedback', () => {
    it('shows the receipt on server confirmation before the refreshed catalog arrives', async () => {
        const post = vi.fn().mockResolvedValue(Response.json({ ok: true }));
        vi.stubGlobal('fetch', post);
        const published = vi.fn();
        const refresh = vi.fn(async () => overview);
        const pending = publishReference(command, refresh, published);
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
        await expect(publishReference(command, refresh, published)).resolves.toEqual({ status: 'rejected', error });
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
        const post = vi.fn(respond);
        vi.stubGlobal('fetch', post);
        const published = vi.fn(),
            refresh = vi.fn();
        await expect(publishReference(command, refresh, published)).resolves.toEqual({ status: 'unknown' });
        expect(post).toHaveBeenCalledOnce();
        expect(published).not.toHaveBeenCalled();
        expect(refresh).not.toHaveBeenCalled();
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
        await expect(publishReference(command, refresh, published)).resolves.toEqual({
            status: 'published',
            refreshed: false,
        });
        expect(published).toHaveBeenCalledOnce();
        expect(post).toHaveBeenCalledOnce();
    });
});
