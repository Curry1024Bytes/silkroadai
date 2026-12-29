import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { findToken, findSystemOwner, checkKey, mockUpload } = vi.hoisted(() => ({
    findToken: vi.fn(),
    findSystemOwner: vi.fn(),
    checkKey: vi.fn(),
    mockUpload: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ prisma: { newApiToken: { findUnique: findToken } } }));
vi.mock('@/lib/newapi/system-token-ownership', () => ({ resolveVerifiedSystemTokenOwner: findSystemOwner }));
vi.mock('@/lib/r2/client', () => ({ uploadImage: mockUpload }));

import { GET, HEAD, POST } from '@/app/api/tools/seedance/upload/route';
import {
    isSeedanceInputUsable,
    isTemporarySeedanceInput,
    sweepExpiredSeedanceInputs,
} from '@/lib/seedance/temporary-inputs';

const user = { id: 'user-1', status: 'active', tenant_id: 'partner', tenant: { status: 'active' } };
const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
);
const wav = Buffer.from(
    '524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000',
    'hex',
);
const image = new File([png], 'ref.png', { type: 'image/png' });
const audio = new File([wav], 'ref.wav', { type: 'audio/wav' });
let directory: string;

beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'seedance-inputs-test-'));
    vi.stubEnv('SEEDANCE_INPUT_DIR', directory);
    vi.stubEnv('R2_ACCOUNT_ID', 'account');
    vi.stubEnv('R2_ACCESS_KEY_ID', 'id');
    vi.stubEnv('R2_SECRET_ACCESS_KEY', 'secret');
    vi.stubEnv('R2_BUCKET_NAME', 'test');
    vi.stubEnv('R2_PUBLIC_URL', 'https://images.llmroute.club');
    findToken.mockResolvedValue({ status: 'active', user });
    findSystemOwner.mockResolvedValue(null);
    vi.stubGlobal('fetch', checkKey);
    checkKey.mockImplementation(() => Response.json({ data: [] }));
    mockUpload.mockResolvedValue('https://images.llmroute.club/seedance-input/ref');
});

afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    await rm(directory, { recursive: true, force: true });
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
        const res = await POST(request(image));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ url: 'https://images.llmroute.club/seedance-input/ref' });
        expect(mockUpload).toHaveBeenCalledWith(
            expect.stringMatching(/^seedance-input\/[0-9a-f-]+$/),
            expect.any(Buffer),
            'image/png',
        );
    });

    it('accepts reference audio with its actual content type', async () => {
        const mp3 = Buffer.alloc(417);
        mp3.writeUInt32BE(0xfffb9000);
        const res = await POST(request(new File([mp3], 'ref.mp3', { type: 'audio/mpeg' })));
        expect(res.status).toBe(200);
        expect(mockUpload).toHaveBeenCalledWith(
            expect.stringMatching(/^seedance-input\/[0-9a-f-]+$/),
            expect.any(Buffer),
            'audio/mpeg',
        );
    });

    it('accepts common M4A reference audio', async () => {
        const m4a = Buffer.from('00000010667479704d344120000000000000001468646c720000000000000000736f756e', 'hex');
        const res = await POST(request(new File([m4a], 'ref.m4a', { type: 'audio/x-m4a' })));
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
        findToken.mockResolvedValueOnce(null);
        const invalid = await POST(request(image));
        expect(invalid.status).toBe(401);
        expect(mockUpload).not.toHaveBeenCalled();
    });

    it('rejects inactive keys, users and tenants before reading the request or contacting new-api', async () => {
        for (const token of [
            { status: 'disabled', user },
            { status: 'active', user: { ...user, status: 'suspended' } },
            { status: 'active', user: { ...user, tenant: { status: 'suspended' } } },
        ]) {
            findToken.mockResolvedValueOnce(token);
            const req = request(image);
            expect((await POST(req)).status).toBe(401);
            expect(req.bodyUsed).toBe(false);
        }
        expect(checkKey).not.toHaveBeenCalled();
        expect(mockUpload).not.toHaveBeenCalled();
    });

    it('checks the exact key and fails closed for rejected or unavailable native authentication', async () => {
        checkKey.mockResolvedValueOnce(new Response(null, { status: 401 }));
        expect((await POST(request(image))).status).toBe(401);
        expect(checkKey).toHaveBeenCalledWith(
            expect.stringMatching(/\/v1\/models$/),
            expect.objectContaining({
                headers: { Authorization: 'Bearer sk-test' },
                redirect: 'error',
            }),
        );
        checkKey.mockRejectedValueOnce(new Error('offline'));
        expect((await POST(request(audio))).status).toBe(503);
        expect(mockUpload).not.toHaveBeenCalled();
    });

    it('still accepts verified system keys', async () => {
        findToken.mockResolvedValueOnce(null);
        findSystemOwner.mockResolvedValueOnce({ id: user.id });
        expect((await POST(request(image))).status).toBe(200);
        expect(findSystemOwner).toHaveBeenCalledWith('test', true);
    });

    it('rejects unsupported media types', async () => {
        const res = await POST(request(new File([Buffer.from('video')], 'ref.mp4', { type: 'video/mp4' })));
        expect(res.status).toBe(400);
        expect((await POST(request(new File([png], 'ref.mp3', { type: 'audio/mpeg' })))).status).toBe(400);
        expect((await POST(request(new File([wav], 'ref.png', { type: 'image/png' })))).status).toBe(400);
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
        const res = await POST(request(image));
        expect(res.status).toBe(503);
    });

    it('returns a controlled 503 when configured R2 is unavailable', async () => {
        mockUpload.mockRejectedValueOnce(new Error('R2 unavailable'));
        const res = await POST(request(image));
        expect(res.status).toBe(503);
        expect((await res.json()).error.message).toContain('参考素材存储暂不可用');
        expect(await readdir(directory)).toEqual([]);
    });

    it('bounds the complete multipart request with and without an accurate Content-Length', async () => {
        const declared = request(image);
        declared.headers.set('content-length', String(21 * 1024 * 1024));
        expect((await POST(declared)).status).toBe(413);
        expect(declared.bodyUsed).toBe(false);
        const large = request(new File([Buffer.alloc(21 * 1024 * 1024)], 'large.png', { type: 'image/png' }));
        large.headers.delete('content-length');
        expect((await POST(large)).status).toBe(413);
        expect(mockUpload).not.toHaveBeenCalled();
    });
});

describe('Seedance local input delivery without R2 credentials', () => {
    beforeEach(() => {
        vi.stubEnv('R2_ACCOUNT_ID', '');
        vi.stubEnv('R2_ACCESS_KEY_ID', '');
        vi.stubEnv('R2_SECRET_ACCESS_KEY', '');
    });

    it.each([image, audio])('serves $type via GET/HEAD using a short-lived opaque query capability', async (file) => {
        const req = request(file);
        req.headers.set('host', 'other.example');
        const res = await POST(req);
        expect(res.status).toBe(200);
        const { url, expires_at, bytes, content_type } = await res.json();
        expect(url).toMatch(/^https:\/\/llmroute\.club\/api\/tools\/seedance\/upload\?token=[\w-]{32}$/);
        expect(Date.parse(expires_at)).toBeGreaterThan(Date.now() + 3500000);
        expect(bytes).toBe(file.size);
        expect(content_type).toBe(file.type);
        const [filename] = await readdir(directory);
        expect(filename).not.toContain(new URL(url).searchParams.get('token'));
        expect((await stat(join(directory, filename))).mode & 0o777).toBe(0o600);
        const head = await HEAD(new NextRequest(url, { method: 'HEAD' }));
        expect(head.status).toBe(200);
        expect(head.body).toBeNull();
        expect(head.headers.get('content-length')).toBe(String(file.size));
        const result = await GET(new NextRequest(url));
        expect(result.status).toBe(200);
        expect(result.headers.get('content-type')).toBe(file.type);
        expect(result.headers.get('cache-control')).toContain('no-store');
        expect(result.headers.get('x-content-type-options')).toBe('nosniff');
        expect(await result.arrayBuffer()).toEqual(await file.arrayBuffer());
        expect(mockUpload).not.toHaveBeenCalled();
        expect(checkKey).toHaveBeenCalledTimes(1);
    });

    it('rejects invalid, duplicate and expired capabilities before cleanup, including on submit', async () => {
        const { url, expires_at } = await (await POST(request(image))).json();
        const endpoint = url.split('?')[0];
        expect(isTemporarySeedanceInput(url)).toBe(true);
        expect(isTemporarySeedanceInput(url.replace('llmroute.club', 'other.example'))).toBe(false);
        expect(await isSeedanceInputUsable(url, user.id)).toBe(true);
        expect(await isSeedanceInputUsable(url, 'other-user')).toBe(false);
        for (const invalid of [endpoint, endpoint + '?token=' + 'a'.repeat(32), url + '&token=other']) {
            expect((await GET(new NextRequest(invalid))).status).toBe(404);
            expect(await isSeedanceInputUsable(invalid, user.id)).toBe(false);
        }
        expect(await sweepExpiredSeedanceInputs()).toBe(0);
        vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expires_at));
        expect((await GET(new NextRequest(url))).status).toBe(404);
        expect((await HEAD(new NextRequest(url, { method: 'HEAD' }))).status).toBe(404);
        expect(await isSeedanceInputUsable(url, user.id)).toBe(false);
        expect(await sweepExpiredSeedanceInputs()).toBe(1);
        expect(await readdir(directory)).toEqual([]);
    });

    it('serializes concurrent quota checks and includes other accounts in total usage', async () => {
        const result = await POST(request(image));
        expect(result.status).toBe(200);
        const [name] = await readdir(directory);
        const [, owner, expires] = name.split('.');
        // Staged writes reserve their full final size even before the last byte reaches disk.
        async function reserve(account: string, index: number, bytes: number) {
            const id = index.toString(16).padStart(64, '0');
            await writeFile(join(directory, [id, account, expires, bytes, 'image_png.part'].join('.')), '');
        }
        const chunk = 16 * 1024 * 1024;
        for (let i = 0; i < 15; i++) await reserve(owner, i, chunk);
        await reserve(owner, 15, chunk - 2 * image.size);
        const results = await Promise.all([POST(request(image)), POST(request(image))]);
        expect(results.map((r) => r.status).sort()).toEqual([200, 429]);
        findToken.mockResolvedValue({ status: 'active', user: { ...user, id: 'other-user' } });
        expect((await POST(request(image))).status).toBe(200);
        for (let i = 16; i < 128; i++) await reserve('f'.repeat(64), i, chunk);
        expect((await POST(request(image))).status).toBe(429);
    });
});
