import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/tools/chat/models/route';
import { POST } from '@/app/api/tools/chat/stream/route';
import { readChatStream } from '@/app/tools/chat/read-chat-stream';
import { PORTAL_SELF_V1_BASE } from '@/lib/seedance/tools-proxy-base';

const auth = { Authorization: 'Bearer sk-test' };
const interrupted = 'Stream interrupted';

function sseResponse(chunks: string[]): Response {
    return new Response(
        new ReadableStream<Uint8Array>({
            start(controller) {
                for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
                controller.close();
            },
        }),
        { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
    );
}

describe('chat tester routes', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('lists unique conversation models available to the supplied key and excludes non-chat endpoints', async () => {
        const fetchMock = vi.fn(async () =>
            Response.json({
                data: [
                    { id: 'gpt-5.6-sol', supported_endpoint_types: ['openai'] },
                    { id: 'claude-opus-5-5', supported_endpoint_types: ['anthropic', 'openai'] },
                    { id: 'gemini-pro' },
                    { id: 'claude-opus-5-5' },
                    { id: 'doubao-seedance-2-0-260128' },
                    { id: 'custom-only-video', supported_endpoint_types: ['openai-video'] },
                    { id: 'custom-media', supported_endpoint_types: ['image-generation'] },
                    { id: 'gpt-5.3-codex-spark' },
                ],
            }),
        );
        vi.stubGlobal('fetch', fetchMock);
        const response = await GET(new NextRequest('http://localhost/api/tools/chat/models', { headers: auth }));
        expect(await response.json()).toEqual({ models: ['claude-opus-5-5', 'gemini-pro', 'gpt-5.6-sol'] });
        expect(fetchMock).toHaveBeenCalledWith(`${PORTAL_SELF_V1_BASE}/v1/models`, { headers: auth });
    });

    it('reports an invalid model list instead of an empty successful catalog', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => Response.json({ success: false, message: 'failed' })),
        );
        const response = await GET(new NextRequest('http://localhost/api/tools/chat/models', { headers: auth }));
        expect(response.status).toBe(502);
    });

    it('passes the API key and request body through the shared Portal chat proxy', async () => {
        const body = JSON.stringify({
            model: 'gpt-5.6-sol',
            messages: [{ role: 'user', content: 'hello' }],
            stream: true,
        });
        const fetchMock = vi.fn(async () => sseResponse(['data: [DONE]\n\n']));
        vi.stubGlobal('fetch', fetchMock);
        const response = await POST(
            new NextRequest('http://localhost/api/tools/chat/stream', { method: 'POST', headers: auth, body }),
        );
        expect(response.headers.get('content-type')).toContain('text/event-stream');
        expect(await response.text()).toBe('data: [DONE]\n\n');
        expect(fetchMock).toHaveBeenCalledWith(`${PORTAL_SELF_V1_BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { ...auth, 'Content-Type': 'application/json' },
            body,
        });
    });

    it('preserves non-2xx responses from the main proxy', async () => {
        const body = { error: { message: 'No available channel' } };
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => Response.json(body, { status: 503 })),
        );
        const response = await POST(
            new NextRequest('http://localhost/api/tools/chat/stream', { method: 'POST', headers: auth, body: '{}' }),
        );
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual(body);
    });
});

describe('chat tester stream decoding', () => {
    it('reads split chunks and CRLF framing up to a terminal marker', async () => {
        const onContent = vi.fn();
        const stream = sseResponse([
            ': keep-alive\r\n\r\n',
            'data: {"choices":[{"delta":{"content":"你',
            '好"}}]}\r\n\r\n',
            'data: {"choices":[{"delta":{"content":"！"}}]}\n\n',
            'data: [DONE]\n\n',
        ]);
        await expect(readChatStream(stream, onContent, interrupted)).resolves.toBe('你好！');
        expect(onContent.mock.calls).toEqual([['你好'], ['你好！']]);
    });

    it('handles the final frame without a line break', async () => {
        const stream = sseResponse(['data: {"choices":[{"delta":{"content":"Answer"},"finish_reason":"stop"}]}']);
        await expect(readChatStream(stream, vi.fn(), interrupted)).resolves.toBe('Answer');
    });

    it('keeps partial output while reporting the server guard error', async () => {
        const onContent = vi.fn();
        const stream = sseResponse([
            'data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n',
            'data: {"choices":[{"delta":{},"finish_reason":"error"}],"error":{"message":"Upstream connection lost"}}\n\n',
            'data: [DONE]\n\n',
        ]);
        await expect(readChatStream(stream, onContent, interrupted)).rejects.toThrow('Upstream connection lost');
        expect(onContent).toHaveBeenCalledWith('Partial');
    });

    it('surfaces an incomplete response and supports ordinary JSON completion responses', async () => {
        const stream = sseResponse(['data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n']);
        await expect(readChatStream(stream, vi.fn(), interrupted)).rejects.toThrow(interrupted);
        await expect(
            readChatStream(Response.json({ choices: [{ message: { content: 'Answer' } }] }), vi.fn(), interrupted),
        ).resolves.toBe('Answer');
        await expect(
            readChatStream(Response.json({ error: { message: 'Provider failed' } }), vi.fn(), interrupted),
        ).rejects.toThrow('Provider failed');
    });
});
