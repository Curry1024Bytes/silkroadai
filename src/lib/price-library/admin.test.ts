import { NextRequest } from 'next/server';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GET, POST } from '@/app/api/admin/price-library/route';
const { resolveAdmin, execute, overview, history } = vi.hoisted(() => ({
    resolveAdmin: vi.fn(),
    execute: vi.fn(),
    overview: vi.fn(),
    history: vi.fn(),
}));
vi.mock('@/lib/admin/auth', () => ({ resolveAdmin }));
vi.mock('./store', () => ({ execute, overview, history, ReviewError: class extends Error {} }));
const url = 'http://localhost/api/admin/price-library';
const post = (body: unknown) =>
    new NextRequest(url, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json' },
    });
const cmd = { action: 'publish', version: 2, slug: 'gpt-5.5', currency: 'USD', rates: { 'token::input': 3 } };
beforeEach(() => {
    vi.clearAllMocks();
    resolveAdmin.mockResolvedValue({ tenant_id: null, user: { id: 'operator' } });
});
describe('platform price review access', () => {
    it('rejects guests and tenant principals before reading or updating any feed', async () => {
        for (const principal of [null, { tenant_id: 'other' }]) {
            resolveAdmin.mockResolvedValue(principal);
            expect((await GET(new NextRequest(url))).status).toBe(401);
            expect((await GET(new NextRequest(url + '?history=model'))).status).toBe(401);
            expect((await POST(post({ ...cmd, confirmed: true }))).status).toBe(401);
        }
        expect(resolveAdmin).toHaveBeenCalledWith(expect.anything(), 'superadmin');
        for (const fn of [execute, overview, history]) expect(fn).not.toHaveBeenCalled();
    });
    it('requires explicit approval, uses the authenticated actor and never caches the response', async () => {
        expect((await POST(post(cmd))).status).toBe(400);
        expect((await POST(post({ ...cmd, confirmed: true, actor: 'other' }))).status).toBe(400);
        expect(execute).not.toHaveBeenCalled();
        const res = await POST(post({ ...cmd, confirmed: true }));
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('private, no-store');
        expect(execute).toHaveBeenCalledWith({ ...cmd, confirmed: true }, 'operator');
    });
});
