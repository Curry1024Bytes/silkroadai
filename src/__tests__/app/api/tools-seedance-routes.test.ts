/**
 * /tools/seedance 三个同源转发路由的守护测试(2026-07-20):
 * 必须转发到 portal 自身 /v1 代理(127.0.0.1:3002),【绝不能】直连 new-api ——
 * seedance-cn 模型的拦截/档次门控/适配器自扣计费都在代理层,直连会绕过计费并触发
 * 无价模型默认预扣(见 tools-proxy-base.ts)。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import { POST as SUBMIT } from '@/app/api/tools/seedance/submit/route';
import { GET as POLL } from '@/app/api/tools/seedance/poll/[id]/route';
import { GET as CONTENT } from '@/app/api/tools/seedance/poll/[id]/content/route';
import { GET as MODELS } from '@/app/api/tools/seedance/models/route';

const mockFetch = vi.fn();

beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

const AUTH = { Authorization: 'Bearer sk-test' };

describe('tools/seedance 转发目标 = portal /v1 代理(不是 new-api)', () => {
    it('submit → POST http://127.0.0.1:3002/v1/videos', async () => {
        const req = new NextRequest('https://x/api/tools/seedance/submit', {
            method: 'POST',
            headers: { ...AUTH, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'seedance2.0-fast-1080p-ref', prompt: 'p' }),
        });
        const res = await SUBMIT(req);
        expect(res.status).toBe(200);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(mockFetch.mock.calls[0][0]).toBe('http://127.0.0.1:3002/v1/videos');
        expect(mockFetch.mock.calls[0][1]).toMatchObject({ method: 'POST', headers: AUTH });
    });

    it('poll → GET http://127.0.0.1:3002/v1/videos/{id}', async () => {
        const req = new NextRequest('https://x/api/tools/seedance/poll/task-1', { headers: AUTH });
        const res = await POLL(req, { params: Promise.resolve({ id: 'task-1' }) });
        expect(res.status).toBe(200);
        expect(mockFetch.mock.calls[0][0]).toBe('http://127.0.0.1:3002/v1/videos/task-1');
    });

    it('content retrieves the completed plugin video with the same key', async () => {
        mockFetch.mockResolvedValue(new Response('video-data', { headers: { 'Content-Type': 'video/mp4' } }));
        const req = new NextRequest('https://x/api/tools/seedance/poll/task-1/content', { headers: AUTH });
        const res = await CONTENT(req, { params: Promise.resolve({ id: 'task-1' }) });
        expect(mockFetch).toHaveBeenCalledWith('http://127.0.0.1:3002/v1/videos/task-1/content', {
            headers: AUTH,
            cache: 'no-store',
        });
        expect(res.headers.get('content-type')).toBe('video/mp4');
        expect(res.headers.get('cache-control')).toContain('no-store');
        expect(await res.text()).toBe('video-data');
    });

    it('content rejects a missing key without fetching any task', async () => {
        const req = new NextRequest('https://x/api/tools/seedance/poll/task-1/content');
        expect((await CONTENT(req, { params: Promise.resolve({ id: 'task-1' }) })).status).toBe(401);
        expect(mockFetch).not.toHaveBeenCalled();
    });

    it('models → GET http://127.0.0.1:3002/v1/models', async () => {
        mockFetch.mockResolvedValue(
            new Response(JSON.stringify({ data: [{ id: 'seedance2.0-pro-720p' }] }), { status: 200 }),
        );
        const req = new NextRequest('https://x/api/tools/seedance/models', { headers: AUTH });
        const res = await MODELS(req);
        expect(res.status).toBe(200);
        expect(mockFetch.mock.calls[0][0]).toBe('http://127.0.0.1:3002/v1/models');
        expect(await res.json()).toEqual({ models: ['seedance2.0-pro-720p'] });
    });

    it('includes the authorized public SD models and their active resolutions, not internal SKUs', async () => {
        mockFetch.mockResolvedValue(
            new Response(
                JSON.stringify({
                    data: [
                        { id: 'sd-2.5' },
                        { id: 'sd-2-fast' },
                        { id: 'sd-2.5-480P' },
                        { id: 'doubao-seedance-2-0-260128' },
                        { id: 'gpt-5' },
                    ],
                }),
            ),
        );
        const res = await MODELS(new NextRequest('https://x/api/tools/seedance/models', { headers: AUTH }));
        const body = await res.json();
        expect(body.models).toEqual(['doubao-seedance-2-0-260128', 'sd-2-fast', 'sd-2.5']);
        expect(body.specialResolutions).toEqual({
            'sd-2.5': expect.arrayContaining(['480p', '720p', '1080p']),
            'sd-2-fast': ['480p', '720p'],
        });
    });

    it('无 Authorization → 401,不发任何上游请求', async () => {
        const req = new NextRequest('https://x/api/tools/seedance/submit', { method: 'POST', body: '{}' });
        expect((await SUBMIT(req)).status).toBe(401);
        expect(mockFetch).not.toHaveBeenCalled();
    });
});
