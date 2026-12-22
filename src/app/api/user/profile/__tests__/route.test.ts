import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PATCH } from '../route';

const mocks = vi.hoisted(() => ({ currentUser: vi.fn(), updateMany: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getCurrentUser: mocks.currentUser }));
vi.mock('@/lib/db', () => ({ prisma: { user: { updateMany: mocks.updateMany } } }));

const user = { id: 'user-1', status: 'active' };

function request(body: unknown, headers: Record<string, string> = {}) {
    return new NextRequest('http://internal/api/user/profile', {
        method: 'PATCH',
        headers: {
            host: 'portal.test',
            origin: 'https://portal.test',
            'content-type': 'application/json',
            ...headers,
        },
        body: JSON.stringify(body),
    });
}

beforeEach(() => {
    vi.resetAllMocks();
    mocks.currentUser.mockResolvedValue(user);
    mocks.updateMany.mockResolvedValue({ count: 1 });
});

describe('PATCH /api/user/profile', () => {
    it('updates only the authenticated active user nickname', async () => {
        const response = await PATCH(request({ nickname: '  Lin  ' }));

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true, nickname: 'Lin' });
        expect(mocks.updateMany).toHaveBeenCalledWith({
            where: { id: user.id, status: 'active' },
            data: { nickname: 'Lin' },
        });
    });

    it('clears blank nicknames and accepts null', async () => {
        for (const nickname of ['', '   ', null]) {
            const response = await PATCH(request({ nickname }));
            expect(response.status).toBe(200);
            expect((await response.json()).nickname).toBeNull();
        }
        expect(mocks.updateMany).toHaveBeenCalledTimes(3);
    });

    it('rejects unauthenticated, inactive and cross-origin requests', async () => {
        mocks.currentUser.mockResolvedValueOnce(null);
        expect((await PATCH(request({ nickname: 'Lin' }))).status).toBe(401);

        mocks.currentUser.mockResolvedValueOnce({ ...user, status: 'banned' });
        expect((await PATCH(request({ nickname: 'Lin' }))).status).toBe(401);

        expect((await PATCH(request({ nickname: 'Lin' }, { origin: 'https://other.test' }))).status).toBe(403);
        expect(mocks.updateMany).not.toHaveBeenCalled();
    });

    it('rejects malformed, extra and overlong input', async () => {
        for (const body of [null, {}, { nickname: 3 }, { nickname: 'n'.repeat(65) }, { nickname: 'Lin', email: 'x' }]) {
            expect((await PATCH(request(body))).status).toBe(400);
        }
        expect(mocks.updateMany).not.toHaveBeenCalled();
    });

    it('returns conflict when the active account check loses a race', async () => {
        mocks.updateMany.mockResolvedValueOnce({ count: 0 });
        expect((await PATCH(request({ nickname: 'Lin' }))).status).toBe(409);
    });

    it('hides database error details', async () => {
        mocks.updateMany.mockRejectedValueOnce(new Error('database detail'));
        const response = await PATCH(request({ nickname: 'Lin' }));
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: 'save_failed' });
    });
});
