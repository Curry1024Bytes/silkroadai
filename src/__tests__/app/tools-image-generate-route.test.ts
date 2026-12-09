import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/tools/image/generate/route';
import { buildImageBody, fixedImageSize } from '@/app/tools/image/request';

const mockFetch = vi.fn();
const TASK_ID = 'a'.repeat(32);

beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = mockFetch as typeof fetch;
});

function postReq(body: Record<string, unknown>, withKey = true, query = ''): NextRequest {
    return new NextRequest(`https://llmroute.club/api/tools/image/generate${query}`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            ...(withKey ? { authorization: 'Bearer sk-test' } : {}),
        },
        body: JSON.stringify(body),
    });
}

function queryReq(taskId: string, withKey = true): NextRequest {
    return new NextRequest(`https://llmroute.club/api/tools/image/generate?task_id=${taskId}`, {
        headers: withKey ? { authorization: 'Bearer sk-test' } : {},
    });
}

describe('/api/tools/image/generate', () => {
    it('requires a key before submitting or querying a paid task', async () => {
        expect((await POST(postReq({ model: 'gpt-image-2', prompt: 'cat' }, false))).status).toBe(401);
        expect((await GET(queryReq(TASK_ID, false))).status).toBe(401);
        expect(mockFetch).not.toHaveBeenCalled();
    });

    it('submits generations asynchronously and returns the task id without waiting for an image', async () => {
        mockFetch.mockResolvedValueOnce(
            Response.json({ code: 'success', data: { task_id: TASK_ID, status: 'IN_PROGRESS' } }),
        );
        const body = { model: 'gpt-image-2.5-sunburst', prompt: '小猫吃鱼' };
        const res = await POST(postReq(body));
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toMatchObject({ data: { task_id: TASK_ID, status: 'IN_PROGRESS' } });
        expect(mockFetch).toHaveBeenCalledWith('http://127.0.0.1:3002/v1/images/generations?async=true', {
            method: 'POST',
            headers: { Authorization: 'Bearer sk-test', 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
    });

    it('submits image edits to the asynchronous edits endpoint', async () => {
        mockFetch.mockResolvedValueOnce(
            Response.json({ code: 'success', data: { task_id: TASK_ID, status: 'IN_PROGRESS' } }),
        );
        await POST(postReq({ model: 'gpt-image-2', prompt: 'edit', image: 'data:image/png;base64,QUJD' }));
        expect(mockFetch.mock.calls[0][0]).toBe('http://127.0.0.1:3002/v1/images/edits?async=true');
    });

    it('uses the same edits endpoint for manually entered image_url and file_id references', async () => {
        for (const input of [{ image_url: 'https://example.com/cat.png' }, { images: [{ file_id: 'file_ref' }] }]) {
            mockFetch.mockResolvedValueOnce(Response.json({ code: 'success', data: { task_id: TASK_ID } }));
            await POST(postReq({ model: 'gpt-image-2', prompt: 'edit', ...input }, true, '?mode=text'));
        }
        expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
            'http://127.0.0.1:3002/v1/images/edits?async=true',
            'http://127.0.0.1:3002/v1/images/edits?async=true',
        ]);
    });

    it('rejects edits with a missing/empty reference without launching paid generation', async () => {
        expect((await POST(postReq({ model: 'gpt-image-2', prompt: 'edit' }, true, '?mode=edit'))).status).toBe(400);
        expect((await POST(postReq({ model: 'gpt-image-2', prompt: 'edit', images: [] }))).status).toBe(400);
        expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects malformed JSON or missing required generation parameters before task creation', async () => {
        const invalid = new NextRequest('https://llmroute.club/api/tools/image/generate', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer sk-test' },
            body: '{ invalid',
        });
        expect((await POST(invalid)).status).toBe(400);
        expect((await POST(postReq({ prompt: 'cat' }))).status).toBe(400);
        expect((await POST(postReq({ model: 'gpt-image-2' }))).status).toBe(400);
        expect(mockFetch).not.toHaveBeenCalled();
    });

    it.each(['gpt-image-2-1k', 'gpt-image-2-2k', 'gpt-image-2-4k'])(
        'generates valid fixed-size SKU payload for %s without any conflicting size fields',
        async (model) => {
            expect(fixedImageSize(model)).not.toBeNull();
            const body = JSON.parse(buildImageBody(model, 'text', 'cat', '9:16', '1024x1536', 1, ''));
            expect(body).toEqual({ model, prompt: 'cat' });
            mockFetch.mockResolvedValueOnce(Response.json({ code: 'success', data: { task_id: TASK_ID } }));
            expect((await POST(postReq(body))).status).toBe(200);
            expect(mockFetch.mock.calls.at(-1)?.[0]).toBe('http://127.0.0.1:3002/v1/images/generations?async=true');
            expect(JSON.parse(mockFetch.mock.calls.at(-1)?.[1].body)).toEqual(body);
        },
    );

    it('keeps the variable-size canonical image model controls', () => {
        expect(fixedImageSize('gpt-image-2')).toBeNull();
        expect(JSON.parse(buildImageBody('gpt-image-2', 'text', 'cat', '9:16', '1024x1536', 1, ''))).toEqual({
            model: 'gpt-image-2',
            prompt: 'cat',
            size: '1024x1536',
        });
    });

    it('uses the Seedream size contract without an ignored aspect_ratio field', () => {
        expect(JSON.parse(buildImageBody('seedream-5-0-pro', 'edit', 'cat', '9:16', '1.5K', 2, 'url'))).toEqual({
            model: 'seedream-5-0-pro',
            prompt: 'cat',
            size: '1.5K',
            n: 2,
            image: 'url',
        });
    });

    it('rejects malformed task ids without calling the backend', async () => {
        expect((await GET(queryReq('../other'))).status).toBe(400);
        expect(mockFetch).not.toHaveBeenCalled();
    });

    it('queries the same user task and preserves an inline image fallback', async () => {
        const result = {
            code: 'success',
            data: { status: 'SUCCESS', data: { data: [{ url: 'data:image/png;base64,QUJD' }] } },
        };
        mockFetch.mockResolvedValueOnce(Response.json(result));
        const res = await GET(queryReq(TASK_ID));
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toEqual(result);
        expect(mockFetch).toHaveBeenCalledWith(`http://127.0.0.1:3002/v1/images/tasks/${TASK_ID}`, {
            headers: { Authorization: 'Bearer sk-test' },
            cache: 'no-store',
        });
    });

    it('preserves backend authorization errors on result lookup', async () => {
        mockFetch.mockResolvedValueOnce(Response.json({ code: 'unauthorized' }, { status: 401 }));
        const res = await GET(queryReq(TASK_ID));
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ code: 'unauthorized' });
    });
});
