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
        const url = 'https://storage.example.com/video.mp4?signature=example';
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

    it('does not retry a timed out submission whose charging outcome is unknown', async () => {
        const context = mockContext();
        context.tool.fetch.mockRejectedValueOnce(new Error('network timeout'));

        await expect(provider.generateVideo.call(context, videoRequest)).rejects.toThrow('提交结果未知');
        expect(context.tool.fetch).toHaveBeenCalledTimes(1);
        expect(context.saveTaskData).not.toHaveBeenCalled();
    });

    it('rejects a local video reference before issuing a request', async () => {
        const context = mockContext();
        const request = { ...videoRequest, images: [{ type: 'base64' as const, mimeType: 'image/png', data: 'AQID' }] };

        await expect(provider.generateVideo.call(context, request)).rejects.toThrow('公网 HTTPS');
        expect(context.tool.fetch).not.toHaveBeenCalled();
    });
});
