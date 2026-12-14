import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
import { GET } from '@/app/v1/assets/gen/[day]/[file]/route';
const domain = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', () => ({ prisma: { partnerApiDomain: { findFirst: domain } } }));
vi.mock('@/lib/r2/client', () => ({ getPublicUrl: (key: string) => 'https://cdn.example/' + key }));
afterEach(() => vi.unstubAllGlobals());
it('only serves generated images on live domains without forwarding client headers or query', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('image', { headers: { 'Content-Type': 'image/png' } }));
    vi.stubGlobal('fetch', fetch);
    const file = '00000000-1111-2222-3333-444444444444.png';
    const run = (name = file) =>
        GET(
            new NextRequest('https://api.example/v1/assets?key=ignored', {
                headers: { host: 'api.example', authorization: 'Bearer ignored' },
            }),
            { params: Promise.resolve({ day: '2026-12-13', file: name }) },
        );
    domain.mockResolvedValue({ state: 'verified' });
    expect((await run()).status).toBe(404);
    domain.mockResolvedValue({ state: 'active' });
    expect((await run('../other.png')).status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
    expect((await run()).status).toBe(200);
    expect(fetch.mock.calls[0][0]).toBe('https://cdn.example/gen/2026-12-13/' + file);
    expect(fetch.mock.calls[0][1].headers).toBeUndefined();
});
