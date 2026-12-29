import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { mockResolveUser, mockUpload } = vi.hoisted(() => ({
    mockResolveUser: vi.fn(),
    mockUpload: vi.fn(),
}));

vi.mock('@/lib/oss/store', () => ({ resolveUserIdFromAuthHeader: mockResolveUser }));
vi.mock('@/lib/r2/client', () => ({ uploadImage: mockUpload }));

import { POST } from '@/app/api/tools/seedance/upload/route';

beforeEach(() => {
    mockResolveUser.mockResolvedValue('user-1');
    mockUpload.mockResolvedValue('https://images.llmroute.club/seedance-input/ref');
});

afterEach(() => {
    vi.clearAllMocks();
});

function request(file?: File, auth = 'Bearer sk-test') {
    const form = new FormData();
    if (file) form.append('file', file);
    return new NextRequest('https://llmroute.club/api/tools/seedance/upload', {
        method: 'POST',
        headers: { authorization: auth },
        body: form,
    });
}

describe('POST /api/tools/seedance/upload', () => {
    it('stores an image and returns an HTTPS URL without sending a data URL', async () => {
        const res = await POST(request(new File([Buffer.from('png')], 'ref.png', { type: 'image/png' })));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ url: 'https://images.llmroute.club/seedance-input/ref' });
        expect(mockUpload).toHaveBeenCalledWith(
            expect.stringMatching(/^seedance-input\/[0-9a-f-]+$/),
            expect.any(Buffer),
            'image/png',
        );
    });

    it('accepts reference audio with its actual content type', async () => {
        const res = await POST(request(new File([Buffer.from('audio')], 'ref.mp3', { type: 'audio/mpeg' })));
        expect(res.status).toBe(200);
        expect(mockUpload).toHaveBeenCalledWith(
            expect.stringMatching(/^seedance-input\/[0-9a-f-]+$/),
            expect.any(Buffer),
            'audio/mpeg',
        );
    });

    it('accepts common M4A reference audio', async () => {
        const res = await POST(request(new File([Buffer.from('audio')], 'ref.m4a', { type: 'audio/x-m4a' })));
        expect(res.status).toBe(200);
        expect(mockUpload).toHaveBeenCalledWith(
            expect.stringMatching(/^seedance-input\/[0-9a-f-]+$/),
            expect.any(Buffer),
            'audio/x-m4a',
        );
    });

    it('rejects missing or invalid credentials before reading the file', async () => {
        const missing = await POST(request(undefined, ''));
        expect(missing.status).toBe(401);
        mockResolveUser.mockResolvedValueOnce(null);
        const invalid = await POST(request(new File([Buffer.from('png')], 'ref.png', { type: 'image/png' })));
        expect(invalid.status).toBe(401);
        expect(mockUpload).not.toHaveBeenCalled();
    });

    it('rejects unsupported media types', async () => {
        const res = await POST(request(new File([Buffer.from('video')], 'ref.mp4', { type: 'video/mp4' })));
        expect(res.status).toBe(400);
        expect(mockUpload).not.toHaveBeenCalled();
    });

    it('rejects images over 20MB and audio over 15MB before storage upload', async () => {
        const image = await POST(
            request(new File([Buffer.alloc(20 * 1024 * 1024 + 1)], 'large.png', { type: 'image/png' })),
        );
        expect(image.status).toBe(400);
        expect(mockUpload).not.toHaveBeenCalled();

        const audio = await POST(
            request(new File([Buffer.alloc(15 * 1024 * 1024 + 1)], 'large.mp3', { type: 'audio/mpeg' })),
        );
        expect(audio.status).toBe(400);
        expect(mockUpload).not.toHaveBeenCalled();
    });

    it('rejects a non-HTTPS public R2 URL', async () => {
        mockUpload.mockResolvedValueOnce('http://images.llmroute.club/seedance-input/ref');
        const res = await POST(request(new File([Buffer.from('png')], 'ref.png', { type: 'image/png' })));
        expect(res.status).toBe(503);
    });

    it('returns a controlled 503 when R2 is not configured or unavailable', async () => {
        mockUpload.mockRejectedValueOnce(new Error('R2 env not configured'));
        const res = await POST(request(new File([Buffer.from('png')], 'ref.png', { type: 'image/png' })));
        expect(res.status).toBe(503);
        expect((await res.json()).error.message).toContain('参考素材存储暂不可用');
    });
});
