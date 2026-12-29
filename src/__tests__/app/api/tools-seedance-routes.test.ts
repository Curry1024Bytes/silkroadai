/**
 * /tools/seedance 三个同源转发路由的守护测试(2026-07-20):
 * 必须转发到 portal 自身 /v1 代理(127.0.0.1:3002),【绝不能】直连 new-api ——
 * seedance-cn 模型的拦截/档次门控/适配器自扣计费都在代理层,直连会绕过计费并触发
 * 无价模型默认预扣(见 tools-proxy-base.ts)。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const findToken = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', () => ({ prisma: { newApiToken: { findUnique: findToken } } }));
vi.mock('@/lib/newapi/system-token-ownership', () => ({ resolveVerifiedSystemTokenOwner: vi.fn() }));
vi.mock('@/lib/r2/client', () => ({ uploadImage: vi.fn() }));

import { POST as UPLOAD } from '@/app/api/tools/seedance/upload/route';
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

describe('tools/seedance 临时素材上传后提交', () => {
    let directory: string;
    const models = 'http://127.0.0.1:3002/v1/models';
    const videos = 'http://127.0.0.1:3002/v1/videos';
    const png = new File(
        [
            Buffer.from(
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
                'base64',
            ),
        ],
        'ref.png',
        { type: 'image/png' },
    );
    const wav = new File(
        [
            Buffer.from(
                '524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000',
                'hex',
            ),
        ],
        'ref.wav',
        { type: 'audio/wav' },
    );

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), 'seedance-submit-'));
        vi.stubEnv('SEEDANCE_INPUT_DIR', directory);
        vi.stubEnv('R2_ACCOUNT_ID', '');
        findToken.mockImplementation(({ where }) => ({
            status: 'active',
            user: { id: where.newapi_token_value === 'test' ? 'owner' : 'other', status: 'active' },
        }));
        mockFetch.mockImplementation((url: string) => {
            if (url === models) return Response.json({ data: [{ id: 'sd-2.5-flash' }] });
            if (url === videos) return Response.json({ id: 'mock-task' }, { status: 202 });
            throw new Error('unexpected request');
        });
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await rm(directory, { recursive: true, force: true });
    });

    async function upload(file: File, auth = AUTH): Promise<{ url: string; expires_at: string }> {
        const body = new FormData();
        body.append('file', file);
        const res = await UPLOAD(
            new NextRequest('https://llmroute.club/api/tools/seedance/upload', {
                method: 'POST',
                headers: auth,
                body,
            }),
        );
        expect(res.status).toBe(200);
        const result = await res.json();
        expect(result.url).toMatch(/^https:\/\/llmroute\.club\/api\/tools\/seedance\/upload\?token=/);
        return result;
    }

    function request(image: string, audio: string) {
        return new NextRequest('https://llmroute.club/api/tools/seedance/submit', {
            method: 'POST',
            headers: { ...AUTH, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'sd-2.5-flash',
                resolution: '480p',
                aspect_ratio: '16:9',
                duration: 5,
                prompt: 'test',
                references: [
                    { type: 'image', role: 'reference', url: image },
                    { type: 'audio', role: 'reference', url: audio },
                ],
            }),
        });
    }

    it('按原始请求将本人图片与音频一起转发一次', async () => {
        const image = await upload(png);
        const audio = await upload(wav);
        const req = request(image.url, audio.url);
        const body = await req.clone().text();
        mockFetch.mockClear();
        const res = await SUBMIT(req);
        expect(res.status).toBe(202);
        expect(await res.json()).toEqual({ id: 'mock-task' });
        expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([models, videos]);
        expect(mockFetch.mock.calls[1][1]).toMatchObject({ method: 'POST', headers: AUTH, body });
    });

    it.each(['过期', '其他账号'])('图片有效但音频属于%s素材时在生成前拒绝', async (reason) => {
        const audio = await upload(wav, reason === '其他账号' ? { Authorization: 'Bearer sk-other' } : AUTH);
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 1000);
        const image = await upload(png);
        if (reason === '过期') clock.mockReturnValue(Date.parse(audio.expires_at));
        mockFetch.mockClear();
        const res = await SUBMIT(request(image.url, audio.url));
        expect(res.status).toBe(400);
        expect((await res.json()).error.message).toContain('重新上传');
        expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([models]);
    });
});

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
