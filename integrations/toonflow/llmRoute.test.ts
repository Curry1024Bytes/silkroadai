import { afterEach, describe, expect, it, vi } from 'vitest';
import provider from './llmRoute';

const base = 'https://api.llmroute.club/v1';
const imageTask = { kind: 'image', taskId: 'image_123' };
const videoTask = { kind: 'video', taskId: 'task_video_123' };
const imageRequest = { model: 'gpt-image-2-1k', prompt: '一片叶子', ratio: '1:1', size: '1024x1024' };
const videoRequest = { model: 'sd-2-mini', prompt: '一片叶子落入水中' };

function mockContext() {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const saveTaskData = vi.fn(async () => {});
    return {
        config: { imageApiKey: 'Bearer sk-image-example', videoApiKey: 'sk-video-example' },
        saveTaskData,
        signWorkspaceMedia: vi.fn(async (_path: string, _base64: string) => ''),
        tool: { fetch, errorMessage: (value: unknown) => JSON.stringify(value) ?? '' },
    };
}

function submitImage() {
    return Response.json({ code: 'success', data: { task_id: imageTask.taskId, status: 'IN_PROGRESS' } });
}

function completeImage(item: Record<string, string>) {
    return Response.json({ code: 'success', data: { status: 'SUCCESS', data: { data: [item] } } });
}

function videoBytes() {
    return new Response(new Uint8Array([0, 0, 0, 8, 102, 116, 121, 112]), {
        headers: { 'Content-Type': 'video/mp4' },
    });
}

afterEach(() => vi.useRealTimers());

describe('LLmRoute Toonflow provider', () => {
    it('submits an asynchronous image and checkpoints the task before polling', async () => {
        const context = mockContext();
        const url = 'https://images.example.com/out.png';
        context.tool.fetch.mockResolvedValueOnce(submitImage()).mockImplementationOnce(async () => {
            expect(context.saveTaskData).toHaveBeenCalledWith(imageTask);
            return completeImage({ url });
        });

        await expect(provider.generateImage.call(context, imageRequest)).resolves.toEqual([
            { type: 'url', mediaType: 'image', url },
        ]);
        expect(context.tool.fetch).toHaveBeenNthCalledWith(
            1,
            base + '/images/generations?async=true',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ model: imageRequest.model, prompt: imageRequest.prompt }),
                headers: expect.objectContaining({ Authorization: 'Bearer sk-image-example' }),
            }),
        );
        expect(context.tool.fetch).toHaveBeenNthCalledWith(
            2,
            base + '/images/tasks/' + imageTask.taskId,
            expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer sk-image-example' }) }),
        );
    });

    it('sends a local reference via image edits and returns an inline fallback image', async () => {
        const context = mockContext();
        context.tool.fetch
            .mockResolvedValueOnce(submitImage())
            .mockResolvedValueOnce(completeImage({ url: 'data:image/png;base64,AQID' }));
        const request = { ...imageRequest, images: [{ type: 'base64' as const, mimeType: 'image/png', data: 'AQID' }] };

        await expect(provider.generateImage.call(context, request)).resolves.toEqual([
            { type: 'base64', mediaType: 'image', mimeType: 'image/png', data: 'AQID' },
        ]);
        expect(context.tool.fetch).toHaveBeenNthCalledWith(
            1,
            base + '/images/edits?async=true',
            expect.objectContaining({
                body: JSON.stringify({
                    model: request.model,
                    prompt: request.prompt,
                    images: [{ image_url: 'data:image/png;base64,AQID' }],
                }),
            }),
        );
    });

    it('submits a public reference and downloads an authenticated MP4', async () => {
        const context = mockContext();
        const taskPath = base + '/videos/' + videoTask.taskId;
        context.tool.fetch
            .mockResolvedValueOnce(Response.json({ id: videoTask.taskId, status: 'queued' }))
            .mockImplementationOnce(async () => {
                expect(context.saveTaskData).toHaveBeenCalledWith(videoTask);
                return Response.json({ status: 'completed' });
            })
            .mockResolvedValueOnce(videoBytes());
        const url = 'https://images.example.com/reference.png';
        const request = { ...videoRequest, prompt: '参考 @image1 的构图', other: { referenceImageUrl: url } };

        await expect(provider.generateVideo.call(context, request)).resolves.toEqual([
            { type: 'binary', mediaType: 'video', mimeType: 'video/mp4', data: expect.any(Uint8Array) },
        ]);
        expect(context.tool.fetch).toHaveBeenNthCalledWith(
            1,
            base + '/videos',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({
                    model: request.model,
                    prompt: request.prompt,
                    duration: 4,
                    resolution: '720p',
                    aspect_ratio: '16:9',
                    references: [{ type: 'image', role: 'reference', url }],
                }),
            }),
        );
        expect(context.tool.fetch).toHaveBeenNthCalledWith(
            3,
            taskPath + '/content',
            expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer sk-video-example' }) }),
        );
    });

    it('forwards a configured reference audio URL alongside a reference image', async () => {
        const context = mockContext();
        context.tool.fetch
            .mockResolvedValueOnce(Response.json({ id: videoTask.taskId, status: 'queued' }))
            .mockResolvedValueOnce(Response.json({ status: 'completed' }))
            .mockResolvedValueOnce(videoBytes());
        const imageUrl = 'https://images.example.com/reference.png';
        const audioUrl = 'https://assets.example.com/reference.wav';

        await provider.generateVideo.call(context, {
            ...videoRequest,
            other: { referenceImageUrl: imageUrl, referenceAudioUrl: audioUrl },
        });

        expect(context.tool.fetch).toHaveBeenNthCalledWith(
            1,
            base + '/videos',
            expect.objectContaining({
                body: JSON.stringify({
                    model: videoRequest.model,
                    prompt: videoRequest.prompt,
                    duration: 4,
                    resolution: '720p',
                    aspect_ratio: '16:9',
                    references: [
                        { type: 'image', role: 'reference', url: imageUrl },
                        { type: 'audio', role: 'reference', url: audioUrl },
                    ],
                }),
            }),
        );
    });

    it('follows a video content redirect without sending the customer key to storage', async () => {
        const context = mockContext();
        const url = 'https://video.sdkkwsys1122.live/video.mp4?signature=example';
        context.tool.fetch
            .mockResolvedValueOnce(Response.json({ status: 'completed' }))
            .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: url } }))
            .mockResolvedValueOnce(videoBytes());

        await provider.resumeTask.call(context, videoTask);

        expect(context.tool.fetch).toHaveBeenNthCalledWith(
            3,
            url,
            expect.objectContaining({ headers: { Accept: 'video/mp4' }, redirect: 'error' }),
        );
        expect(context.tool.fetch.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
        expect(context.saveTaskData).not.toHaveBeenCalled();
    });

    it('rejects video content redirects outside the production media origins', async () => {
        const context = mockContext();
        context.tool.fetch.mockResolvedValueOnce(Response.json({ status: 'completed' })).mockResolvedValueOnce(
            new Response(null, {
                status: 302,
                headers: { Location: 'https://attacker.example/video.mp4?signature=example' },
            }),
        );

        await expect(provider.resumeTask.call(context, videoTask)).rejects.toThrow('已接入的媒体服务');
        expect(context.tool.fetch).toHaveBeenCalledTimes(2);
    });

    it('retries temporary query errors and resumes without a second POST', async () => {
        vi.useFakeTimers();
        const context = mockContext();
        context.tool.fetch
            .mockResolvedValueOnce(new Response(null, { status: 429 }))
            .mockResolvedValueOnce(Response.json({ code: 'success', data: { status: 'IN_PROGRESS' } }))
            .mockResolvedValueOnce(completeImage({ b64_json: 'AQID' }));
        const result = provider.resumeTask.call(context, imageTask);

        await vi.advanceTimersByTimeAsync(6_000);

        await expect(result).resolves.toEqual([
            { type: 'base64', mediaType: 'image', mimeType: 'image/png', data: 'AQID' },
        ]);
        expect(context.tool.fetch).toHaveBeenCalledTimes(3);
        expect(
            context.tool.fetch.mock.calls.every(
                ([url, init]) => url === base + '/images/tasks/image_123' && !init?.method,
            ),
        ).toBe(true);
    });

    it('stops on an explicit failed generation', async () => {
        const context = mockContext();
        context.tool.fetch.mockResolvedValueOnce(Response.json({ status: 'failed', error: { message: '生成失败' } }));

        await expect(provider.resumeTask.call(context, videoTask)).rejects.toMatchObject({ code: 'MEDIA_TASK_FAILED' });
        expect(context.tool.fetch).toHaveBeenCalledTimes(1);
    });

    it.each([
        [400, 'not_submitted', '未提交到模型'],
        [429, 'rejected', '生成请求已被拒绝'],
    ] as const)('reports a confirmed %i submission failure without resubmitting', async (status, state, reason) => {
        const context = mockContext();
        context.tool.fetch.mockResolvedValueOnce(
            Response.json(
                { error: { message: '校验未通过' } },
                { status, headers: { 'X-LLmRoute-Submission-State': state } },
            ),
        );
        await expect(provider.generateVideo.call(context, videoRequest)).rejects.toMatchObject({
            status,
            code: 'MEDIA_TASK_FAILED',
            message: expect.stringContaining(reason),
        });
        expect(context.tool.fetch).toHaveBeenCalledTimes(1);
        expect(context.saveTaskData).not.toHaveBeenCalled();
    });

    it('keeps an unmarked error recoverable without a second POST', async () => {
        const context = mockContext();
        context.tool.fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
        const submission = provider.generateVideo.call(context, videoRequest);
        await expect(submission).rejects.toThrow('HTTP 409');
        expect(context.tool.fetch).toHaveBeenCalledTimes(1);
        expect(context.saveTaskData).not.toHaveBeenCalled();
    });

    it('does not retry a timed out submission whose charging outcome is unknown', async () => {
        const context = mockContext();
        context.tool.fetch.mockRejectedValueOnce(new Error('network timeout'));

        await expect(provider.generateVideo.call(context, videoRequest)).rejects.toThrow('提交结果未知');
        expect(context.tool.fetch).toHaveBeenCalledTimes(1);
        expect(context.saveTaskData).not.toHaveBeenCalled();
    });

    it('signs one canvas reference through the current workspace bridge', async () => {
        const context = mockContext();
        const path = 'workspaces/story/frame.png';
        const base64 = 'AQID';
        const url = 'https://objects.example.test/private/frame.png?signature=short-lived';
        context.signWorkspaceMedia.mockResolvedValueOnce(url);
        context.tool.fetch
            .mockResolvedValueOnce(Response.json({ id: videoTask.taskId, status: 'queued' }))
            .mockResolvedValueOnce(Response.json({ status: 'completed' }))
            .mockResolvedValueOnce(videoBytes());

        await provider.generateVideo.call(context, {
            ...videoRequest,
            prompt: '参考 @image1 的构图',
            images: [{ type: 'base64', mimeType: 'image/png', data: base64, name: path }],
        });

        expect(context.signWorkspaceMedia).toHaveBeenCalledOnce();
        expect(context.signWorkspaceMedia).toHaveBeenCalledWith(path, base64);
        expect(context.tool.fetch).toHaveBeenNthCalledWith(
            1,
            base + '/videos',
            expect.objectContaining({
                body: JSON.stringify({
                    model: videoRequest.model,
                    prompt: '参考 @image1 的构图',
                    duration: 4,
                    resolution: '720p',
                    aspect_ratio: '16:9',
                    references: [{ type: 'image', role: 'reference', url }],
                }),
            }),
        );
    });

    it('maps a Toonflow single-image reference marker and forwards the signed canvas image', async () => {
        const context = mockContext();
        const path = 'workspaces/story/frame.png';
        const url = 'https://objects.example.test/private/frame.png?signature=short-lived';
        context.signWorkspaceMedia.mockResolvedValueOnce(url);
        context.tool.fetch
            .mockResolvedValueOnce(Response.json({ id: videoTask.taskId, status: 'queued' }))
            .mockResolvedValueOnce(Response.json({ status: 'completed' }))
            .mockResolvedValueOnce(videoBytes());

        await provider.generateVideo.call(context, {
            ...videoRequest,
            model: 'sd-2.5-flash',
            prompt: '让画面参考 {{ref 1}} 的构图',
            resolution: '480p',
            images: [{ type: 'base64', mimeType: 'image/png', data: 'AQID', name: path }],
            referenceOrder: [{ type: 'image', index: 0 }],
        });

        expect(context.signWorkspaceMedia).toHaveBeenCalledWith(path, 'AQID');
        expect(context.tool.fetch).toHaveBeenNthCalledWith(
            1,
            base + '/videos',
            expect.objectContaining({
                body: JSON.stringify({
                    model: 'sd-2.5-flash',
                    prompt: '让画面参考 @image1 的构图',
                    duration: 4,
                    resolution: '480p',
                    aspect_ratio: '16:9',
                    references: [{ type: 'image', role: 'reference', url }],
                }),
            }),
        );
    });

    it('signs a canvas audio reference through the current workspace bridge', async () => {
        const context = mockContext();
        const path = 'workspaces/story/reference.wav';
        const base64 = 'AQID';
        const url = 'https://objects.example.test/private/reference.wav?signature=short-lived';
        context.signWorkspaceMedia.mockResolvedValueOnce(url);
        context.tool.fetch
            .mockResolvedValueOnce(Response.json({ id: videoTask.taskId, status: 'queued' }))
            .mockResolvedValueOnce(Response.json({ status: 'completed' }))
            .mockResolvedValueOnce(videoBytes());

        await provider.generateVideo.call(context, {
            ...videoRequest,
            model: 'sd-2.5-flash',
            audios: [{ type: 'base64', mimeType: 'audio/wav', data: base64, name: path }],
        });

        expect(context.signWorkspaceMedia).toHaveBeenCalledWith(path, base64);
        expect(context.tool.fetch).toHaveBeenNthCalledWith(
            1,
            base + '/videos',
            expect.objectContaining({
                body: JSON.stringify({
                    model: 'sd-2.5-flash',
                    prompt: videoRequest.prompt,
                    duration: 4,
                    resolution: '480p',
                    aspect_ratio: '16:9',
                    references: [{ type: 'audio', role: 'reference', url }],
                }),
            }),
        );
    });

    it('maps the sole image reference when Toonflow omits referenceOrder for the custom provider', async () => {
        const context = mockContext();
        const path = 'workspaces/story/frame.png';
        const url = 'https://objects.example.test/private/frame.png?signature=short-lived';
        context.signWorkspaceMedia.mockResolvedValueOnce(url);
        context.tool.fetch
            .mockResolvedValueOnce(Response.json({ id: videoTask.taskId, status: 'queued' }))
            .mockResolvedValueOnce(Response.json({ status: 'completed' }))
            .mockResolvedValueOnce(videoBytes());

        await provider.generateVideo.call(context, {
            ...videoRequest,
            model: 'sd-2.5-flash',
            prompt: '让画面参考 {{ref 1}} 的构图',
            resolution: '480p',
            images: [{ type: 'base64', mimeType: 'image/png', data: 'AQID', name: path }],
        });

        expect(context.signWorkspaceMedia).toHaveBeenCalledOnce();
        expect(context.signWorkspaceMedia).toHaveBeenCalledWith(path, 'AQID');
        expect(context.tool.fetch).toHaveBeenNthCalledWith(
            1,
            base + '/videos',
            expect.objectContaining({
                body: JSON.stringify({
                    model: 'sd-2.5-flash',
                    prompt: '让画面参考 @image1 的构图',
                    duration: 4,
                    resolution: '480p',
                    aspect_ratio: '16:9',
                    references: [{ type: 'image', role: 'reference', url }],
                }),
            }),
        );
    });

    it('rejects multiple images and unsupported video reference shapes before generation', async () => {
        const context = mockContext();
        const canvasImage = {
            type: 'base64' as const,
            mimeType: 'image/png',
            data: 'AQID',
            name: 'workspaces/story/frame.png',
        };
        const twoImages = { ...videoRequest, images: [canvasImage, canvasImage] };
        await expect(provider.generateVideo.call(context, twoImages)).rejects.toThrow('一张参考图');

        await expect(
            provider.generateVideo.call(context, {
                ...videoRequest,
                firstFrame: canvasImage,
                referenceOrder: [{ type: 'firstFrame' }],
            }),
        ).rejects.toThrow('首帧或尾帧');
        await expect(
            provider.generateVideo.call(context, {
                ...videoRequest,
                videos: [{ type: 'base64', mimeType: 'video/mp4', data: 'AQID' }],
                referenceOrder: [{ type: 'video', index: 0 }],
            }),
        ).rejects.toThrow('参考视频');
        await expect(
            provider.generateVideo.call(context, {
                ...videoRequest,
                audios: [
                    { type: 'base64', mimeType: 'audio/wav', data: 'AQID', name: 'workspaces/story/reference.wav' },
                    { type: 'base64', mimeType: 'audio/wav', data: 'AQID', name: 'workspaces/story/reference-2.wav' },
                ],
                referenceOrder: [{ type: 'audio', index: 0 }],
            }),
        ).rejects.toThrow('只支持一条参考音频');

        const conflict = {
            ...videoRequest,
            images: [canvasImage],
            other: { referenceImageUrl: 'https://images.example.test/manual.png' },
        };
        await expect(provider.generateVideo.call(context, conflict)).rejects.toThrow('不能同时使用两种方式');
        expect(context.signWorkspaceMedia).not.toHaveBeenCalled();
        expect(context.tool.fetch).not.toHaveBeenCalled();
    });

    it.each(['@image1 转动', '参考@audio1', '参考 @image2', '@audio0'])(
        'rejects a missing reference before submission: %s',
        async (prompt) => {
            const context = mockContext();
            await expect(provider.generateVideo.call(context, { ...videoRequest, prompt })).rejects.toThrow(
                '缺少对应素材',
            );
            expect(context.tool.fetch).not.toHaveBeenCalled();
            expect(context.saveTaskData).not.toHaveBeenCalled();
        },
    );

    it('maps audio and image markers by type before sending the selected Flash request', async () => {
        const context = mockContext();
        const image = 'https://objects.example.test/frame.png';
        const audio = 'https://objects.example.test/voice.wav';
        context.signWorkspaceMedia.mockResolvedValueOnce(image).mockResolvedValueOnce(audio);
        context.tool.fetch
            .mockResolvedValueOnce(Response.json({ id: videoTask.taskId, status: 'queued' }))
            .mockResolvedValueOnce(Response.json({ status: 'completed' }))
            .mockResolvedValueOnce(videoBytes());
        await provider.generateVideo.call(context, {
            ...videoRequest,
            model: 'sd-2.5-flash',
            prompt: '按 {{ref 1}} 的节奏展示 {{ref 2}}',
            resolution: '480p',
            images: [{ type: 'base64', mimeType: 'image/png', data: 'AQID', name: 'assets/frame.png' }],
            audios: [{ type: 'base64', mimeType: 'audio/wav', data: 'BAUG', name: 'assets/voice.wav' }],
            referenceOrder: [
                { type: 'audio', index: 0 },
                { type: 'image', index: 0 },
            ],
            other: { referenceImageUrl: '', referenceAudioUrl: ' ' },
        });
        expect(JSON.parse(String(context.tool.fetch.mock.calls[0][1]?.body))).toMatchObject({
            model: 'sd-2.5-flash',
            resolution: '480p',
            aspect_ratio: '16:9',
            prompt: '按 @audio1 的节奏展示 @image1',
            references: [
                { type: 'image', role: 'reference', url: image },
                { type: 'audio', role: 'reference', url: audio },
            ],
        });
    });

    it('rejects a reference marker with no matching image before generation', async () => {
        const context = mockContext();
        await expect(
            provider.generateVideo.call(context, {
                ...videoRequest,
                prompt: '参考 {{ref 2}}',
                images: [{ type: 'base64', mimeType: 'image/png', data: 'AQID', name: 'workspaces/story/frame.png' }],
                referenceOrder: [{ type: 'image', index: 0 }],
            }),
        ).rejects.toThrow('{{ref 2}}');
        expect(context.signWorkspaceMedia).not.toHaveBeenCalled();
        expect(context.tool.fetch).not.toHaveBeenCalled();
    });

    it('rejects a pathless canvas image and an insecure manual URL before generation', async () => {
        const context = mockContext();
        await expect(
            provider.generateVideo.call(context, {
                ...videoRequest,
                images: [{ type: 'base64', mimeType: 'image/png', data: 'AQID' }],
            }),
        ).rejects.toThrow('当前工作区');
        await expect(
            provider.generateVideo.call(context, {
                ...videoRequest,
                other: { referenceImageUrl: 'http://images.example.test/frame.png' },
            }),
        ).rejects.toThrow('HTTPS');
        expect(context.signWorkspaceMedia).not.toHaveBeenCalled();
        expect(context.tool.fetch).not.toHaveBeenCalled();
    });

    it.each([
        ['localhost', 'https://localhost/frame.png'],
        ['a localhost subdomain', 'https://media.localhost/frame.png'],
        ['a private IPv4 loopback address', 'https://127.0.0.1/frame.png'],
        ['a private IPv4 RFC1918 address', 'https://192.168.1.10/frame.png'],
        ['an IPv4-mapped private IPv6 address', 'https://[::ffff:127.0.0.1]/frame.png'],
        ['an IPv6 loopback address', 'https://[::1]/frame.png'],
        ['an IPv6 unique-local address', 'https://[fd00::1]/frame.png'],
        ['an IPv6 link-local address', 'https://[fe80::1]/frame.png'],
        ['an internal hostname', 'https://assets.internal/frame.png'],
    ] as const)('rejects %s reference URLs before generation', async (_label, url) => {
        const context = mockContext();

        await expect(
            provider.generateVideo.call(context, {
                ...videoRequest,
                other: { referenceImageUrl: url },
            }),
        ).rejects.toThrow('可公开读取的 HTTPS URL');
        expect(context.signWorkspaceMedia).not.toHaveBeenCalled();
        expect(context.tool.fetch).not.toHaveBeenCalled();
    });

    it('accepts a normal public HTTPS reference URL', async () => {
        const context = mockContext();
        const url = 'https://cdn.example.com/frame.png';
        context.tool.fetch
            .mockResolvedValueOnce(Response.json({ id: videoTask.taskId, status: 'queued' }))
            .mockResolvedValueOnce(Response.json({ status: 'completed' }))
            .mockResolvedValueOnce(videoBytes());

        await expect(
            provider.generateVideo.call(context, {
                ...videoRequest,
                other: { referenceImageUrl: url },
            }),
        ).resolves.toEqual([
            { type: 'binary', mediaType: 'video', mimeType: 'video/mp4', data: expect.any(Uint8Array) },
        ]);
        expect(context.tool.fetch).toHaveBeenNthCalledWith(
            1,
            base + '/videos',
            expect.objectContaining({ body: expect.stringContaining(url) }),
        );
    });
});
