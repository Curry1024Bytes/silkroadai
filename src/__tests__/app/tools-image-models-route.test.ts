import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/tools/image/models/route';

const mockFetch = vi.fn();

beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = mockFetch as typeof fetch;
});

function req(withKey = true): NextRequest {
    return new NextRequest('https://llmroute.club/api/tools/image/models', {
        headers: withKey ? { authorization: 'Bearer sk-test' } : {},
    });
}

describe('GET /api/tools/image/models', () => {
    it('requires an API key', async () => {
        expect((await GET(req(false))).status).toBe(401);
        expect(mockFetch).not.toHaveBeenCalled();
    });

    it('lists key-authorized GPT image variants and Seedream while excluding chat, hidden names and duplicates', async () => {
        mockFetch.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    data: [
                        { id: 'gpt-image-2' },
                        { id: 'gpt-image-2-1k' },
                        { id: 'gpt-image-2-2k' },
                        { id: 'gpt-image-2-4k' },
                        { id: 'gemini-3-pro-image-preview' },
                        { id: 'gemini_3.1_flash_image_preview' },
                        { id: 'seedream-5-0-pro' },
                        { id: 'gpt-image-2-1k' },
                        { id: 'gpt-5.4' },
                    ],
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );

        const res = await GET(req());
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            models: [
                'gemini-3-pro-image-preview',
                'gpt-image-2',
                'gpt-image-2-1k',
                'gpt-image-2-2k',
                'gpt-image-2-4k',
                'seedream-5-0-pro',
            ],
        });
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(mockFetch).toHaveBeenCalledWith('http://127.0.0.1:3002/v1/models', {
            headers: { Authorization: 'Bearer sk-test' },
            cache: 'no-store',
        });
    });

    it('preserves an upstream authentication error', async () => {
        mockFetch.mockResolvedValueOnce(
            new Response(JSON.stringify({ error: { message: 'invalid key' } }), {
                status: 401,
                headers: { 'content-type': 'application/json' },
            }),
        );
        const res = await GET(req());
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: { message: 'invalid key' } });
    });
});
