import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeQualityProbe, modelQualityOrigin, readQualityStream } from './protocol';

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

function events(...payloads: unknown[]) {
    return payloads.map((payload) => `data: ${JSON.stringify(payload)}\r\n\r\n`).join('');
}

function splitStream(frames: string) {
    const data = new TextEncoder().encode(frames);
    return new ReadableStream<Uint8Array>({
        start(controller) {
            for (let offset = 0; offset < data.length; offset += 17)
                controller.enqueue(data.slice(offset, offset + 17));
            controller.close();
        },
    });
}

const response = {
    id: 'resp_valid',
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '答案' }] }],
};

describe('model quality response protocols', () => {
    it('reads the completed assistant output across split SSE frames', async () => {
        const stream = splitStream(
            ': keep-alive\r\n\r\n' + events({ type: 'response.completed', response }) + 'data: [DONE]\r\n\r\n',
        );
        await expect(readQualityStream('responses', 'reasoning', stream)).resolves.toEqual({
            state: 'completed',
            responseId: 'resp_valid',
            text: '答案',
            toolCalls: [],
        });
    });

    it('treats a partial Responses stream as incomplete even when it has emitted text', async () => {
        const stream = splitStream(
            events(
                { type: 'response.created', response: { id: 'resp_partial' } },
                { type: 'response.output_text.delta', delta: '12' },
            ),
        );
        await expect(readQualityStream('responses', 'reasoning', stream)).resolves.toEqual({
            state: 'incomplete',
            reason: 'stream_interrupted',
            responseId: 'resp_partial',
        });
    });

    it('assembles the Claude tool arguments from fragmented native JSON deltas', async () => {
        const stream = splitStream(
            events(
                { type: 'message_start', message: { id: 'msg_valid' } },
                {
                    type: 'content_block_start',
                    index: 0,
                    content_block: { type: 'tool_use', name: 'record', input: {} },
                },
                { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"a":' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '123}' } },
                { type: 'content_block_stop', index: 0 },
                { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
                { type: 'message_stop' },
            ),
        );
        await expect(readQualityStream('messages', 'tool', stream)).resolves.toEqual({
            state: 'completed',
            responseId: 'msg_valid',
            text: '',
            toolCalls: [{ name: 'record', input: { a: 123 } }],
        });
    });

    it('excludes a Claude response truncated at the output cap from quality scoring', async () => {
        const stream = splitStream(
            events(
                { type: 'message_start', message: { id: 'msg_short' } },
                { type: 'message_delta', delta: { stop_reason: 'max_tokens' } },
                { type: 'message_stop' },
            ),
        );
        await expect(readQualityStream('messages', 'reasoning', stream)).resolves.toEqual({
            state: 'incomplete',
            reason: 'response_incomplete',
            responseId: 'msg_short',
        });
    });

    it('sends the dedicated key to the native API and persists its receipt before grading', async () => {
        const fetchProbe = vi.fn().mockResolvedValue(
            new Response(events({ type: 'response.completed', response }), {
                headers: {
                    'Content-Type': 'text/event-stream',
                    'X-Oneapi-Request-Id': 'req_a',
                    'X-Silkroadai-Failover': 'attempt=2',
                },
            }),
        );
        vi.stubGlobal('fetch', fetchProbe);
        const receipt = vi.fn(async () => {});
        await expect(
            executeQualityProbe(
                {
                    origin: 'https://api.example.test',
                    key: 'sk-synthetic-placeholder',
                    protocol: 'responses',
                    kind: 'reasoning',
                    model: 'gpt-probe-model',
                    benchmark: { prompt: 'Solve', expected: '12' },
                },
                receipt,
            ),
        ).resolves.toMatchObject({ state: 'completed' });
        expect(fetchProbe).toHaveBeenCalledTimes(1);
        expect(fetchProbe).toHaveBeenCalledWith(
            'https://api.example.test/v1/responses',
            expect.objectContaining({
                method: 'POST',
                redirect: 'error',
                headers: expect.objectContaining({ Authorization: 'Bearer sk-synthetic-placeholder' }),
                body: expect.stringContaining('"stream":true'),
            }),
        );
        expect(receipt).toHaveBeenCalledWith({ requestId: 'req_a', proxyRetried: true });
    });

    it('uses a loopback fixture origin and rejects insecure remote or path-bearing origins', () => {
        vi.stubEnv('MODEL_QUALITY_API_ORIGIN', 'http://127.0.0.1:3002');
        expect(modelQualityOrigin()).toBe('http://127.0.0.1:3002');
        vi.stubEnv('MODEL_QUALITY_API_ORIGIN', 'http://api.example.test');
        expect(modelQualityOrigin()).toBeNull();
        vi.stubEnv('MODEL_QUALITY_API_ORIGIN', 'https://api.example.test/v1');
        expect(modelQualityOrigin()).toBeNull();
    });
});
