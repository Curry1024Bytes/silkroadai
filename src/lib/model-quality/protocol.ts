import type { benchmarkFor } from './benchmarks';
import type { QualityCheckKind, QualityProtocol } from './types';

const MAX_STREAM_BYTES = 2 * 1024 * 1024;
export const QUALITY_PROBE_TIMEOUT_MS = 10 * 60_000;

type JsonObject = Record<string, unknown>;
type Benchmark = ReturnType<typeof benchmarkFor>;

export interface QualityProbeReceipt {
    requestId: string | null;
    proxyRetried: boolean;
}

export type QualityProbeResult =
    | { state: 'completed'; responseId: string | null; text: string; toolCalls: { name: string; input: unknown }[] }
    | { state: 'incomplete'; responseId: string | null; reason: string };

function record(value: unknown): JsonObject | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : null;
}

function list(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function validId(value: unknown): string | null {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value) ? value : null;
}

export function modelQualityOrigin(): string | null {
    try {
        const url = new URL(process.env.MODEL_QUALITY_API_ORIGIN?.trim() || 'https://api.llmroute.club');
        const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        const permittedScheme = url.protocol === 'https:' || (url.protocol === 'http:' && loopback);
        if (!permittedScheme || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
            return null;
        return url.origin;
    } catch {
        return null;
    }
}

function requestBody(protocol: QualityProtocol, model: string, kind: QualityCheckKind, benchmark: Benchmark) {
    if (protocol === 'messages') {
        return {
            model,
            messages: [{ role: 'user', content: benchmark.prompt }],
            max_tokens: 1024,
            stream: true,
            ...(benchmark.tool && {
                tools: [
                    {
                        name: benchmark.tool.name,
                        description: benchmark.tool.description,
                        input_schema: benchmark.tool.inputSchema,
                    },
                ],
            }),
        };
    }
    return {
        model,
        instructions: 'Follow the user task and its requested output format.',
        input: benchmark.prompt,
        stream: true,
        store: false,
        reasoning: { effort: 'low' },
        max_output_tokens: kind === 'animation' ? 4096 : 1024,
    };
}

function incomplete(reason: string, responseId: string | null = null): QualityProbeResult {
    return { state: 'incomplete', responseId, reason };
}

function responsesResult(response: JsonObject, responseId: string | null): QualityProbeResult {
    if (response.status !== 'completed') return incomplete('response_incomplete', responseId);
    const outputs = list(response.output).map(record);
    const messages = outputs.filter((output) => output?.type === 'message' && output.role === 'assistant');
    const content = messages.flatMap((message) => list(message?.content).map(record));
    const answer = content
        .filter((part) => part?.type === 'output_text')
        .map((part) => text(part?.text))
        .join('');
    if (!answer.trim() || content.some((part) => part?.type === 'refusal')) return incomplete('no_answer', responseId);
    return { state: 'completed', responseId, text: answer, toolCalls: [] };
}

type ClaudeBlock =
    | { type: 'text'; text: string; stopped: boolean }
    | { type: 'tool_use'; name: string; input: unknown; delta: string; stopped: boolean };

function parseInput(delta: string, original: unknown) {
    if (!delta) return original;
    try {
        return JSON.parse(delta) as unknown;
    } catch {
        return null;
    }
}

function parseEvent(frame: string): JsonObject | null {
    const data = frame
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
    if (!data || data === '[DONE]') return null;
    return record(JSON.parse(data));
}

export async function* streamEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<JsonObject> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    let bytes = 0;
    try {
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done) return;
            bytes += chunk.value.byteLength;
            if (bytes > MAX_STREAM_BYTES) throw new Error('stream_too_large');
            pending += decoder.decode(chunk.value, { stream: true });
            let end = /\r?\n\r?\n/.exec(pending);
            while (end) {
                const event = parseEvent(pending.slice(0, end.index).replace(/\r\n/g, '\n'));
                pending = pending.slice(end.index + end[0].length);
                if (event) yield event;
                end = /\r?\n\r?\n/.exec(pending);
            }
        }
    } finally {
        // The Portal may tee this stream for logging. Its other reader can still be draining.
        void reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

export async function readQualityStream(
    protocol: QualityProtocol,
    kind: QualityCheckKind,
    body: ReadableStream<Uint8Array>,
    onEvent?: (event: JsonObject) => void,
): Promise<QualityProbeResult> {
    let responseId: string | null = null;
    let stopReason: string | null = null;
    let messageStarted = false;
    let terminal: QualityProbeResult | null = null;
    const blocks = new Map<number, ClaudeBlock>();
    try {
        for await (const event of streamEvents(body)) {
            // Drain through EOF after a terminal event so the gateway can finish its own accounting.
            if (terminal) continue;
            onEvent?.(event);
            if (event.type === 'error') return incomplete('upstream_error', responseId);
            if (protocol === 'responses') {
                const response = record(event.response);
                responseId = validId(response?.id) ?? responseId;
                if (event.type === 'response.failed' || event.type === 'response.incomplete')
                    return incomplete('response_incomplete', responseId);
                if (event.type === 'response.completed' && response) terminal = responsesResult(response, responseId);
                continue;
            }

            if (event.type === 'message_start') {
                messageStarted = true;
                responseId = validId(record(event.message)?.id);
            }
            if (event.type === 'message_delta') stopReason = text(record(event.delta)?.stop_reason) || stopReason;
            if (event.type === 'message_stop') {
                const validStop = stopReason === 'end_turn' || (kind === 'tool' && stopReason === 'tool_use');
                if (!messageStarted || !validStop || [...blocks.values()].some((block) => !block.stopped))
                    return incomplete('response_incomplete', responseId);
                const ordered = [...blocks.entries()].sort(([left], [right]) => left - right).map(([, block]) => block);
                const answer = ordered.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
                const toolCalls = ordered.flatMap((block) =>
                    block.type === 'tool_use'
                        ? [{ name: block.name, input: parseInput(block.delta, block.input) }]
                        : [],
                );
                if (kind !== 'tool' && !answer.trim()) return incomplete('no_answer', responseId);
                terminal = { state: 'completed', responseId, text: answer, toolCalls };
                continue;
            }

            if (typeof event.index !== 'number' || !Number.isSafeInteger(event.index) || event.index < 0) continue;
            if (event.type === 'content_block_start') {
                const content = record(event.content_block);
                if (content?.type === 'text')
                    blocks.set(event.index, { type: 'text', text: text(content.text), stopped: false });
                if (content?.type === 'tool_use')
                    blocks.set(event.index, {
                        type: 'tool_use',
                        name: text(content.name),
                        input: content.input,
                        delta: '',
                        stopped: false,
                    });
            }
            const block = blocks.get(event.index);
            if (!block) continue;
            if (event.type === 'content_block_stop') block.stopped = true;
            if (event.type === 'content_block_delta') {
                const delta = record(event.delta);
                if (block.type === 'text' && delta?.type === 'text_delta') block.text += text(delta.text);
                if (block.type === 'tool_use' && delta?.type === 'input_json_delta')
                    block.delta += text(delta.partial_json);
            }
        }
        return terminal ?? incomplete('stream_interrupted', responseId);
    } catch {
        return terminal ?? incomplete('stream_interrupted', responseId);
    }
}

export async function executeQualityProbe(
    args: {
        origin: string;
        key: string;
        protocol: QualityProtocol;
        kind: QualityCheckKind;
        model: string;
        benchmark: Benchmark;
    },
    recordReceipt: (receipt: QualityProbeReceipt) => Promise<void>,
): Promise<QualityProbeResult> {
    const { origin, key, protocol, kind, model, benchmark } = args;
    let response: Response;
    try {
        response = await fetch(`${origin}/v1/${protocol}`, {
            method: 'POST',
            headers: {
                Accept: 'text/event-stream',
                'Content-Type': 'application/json',
                ...(protocol === 'responses'
                    ? { Authorization: `Bearer ${key}` }
                    : { 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
            },
            body: JSON.stringify(requestBody(protocol, model, kind, benchmark)),
            redirect: 'error',
            signal: AbortSignal.timeout(QUALITY_PROBE_TIMEOUT_MS),
        });
    } catch {
        return incomplete('request_interrupted');
    }
    try {
        await recordReceipt({
            requestId: validId(response.headers.get('x-oneapi-request-id')),
            proxyRetried:
                response.headers.has('x-silkroadai-failover') || response.headers.has('x-silkroadai-stream-failover'),
        });
        if (!response.ok) return incomplete(`http_${response.status}`);
        if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream'))
            return incomplete('unexpected_response');
        return await readQualityStream(protocol, kind, response.body);
    } finally {
        if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
    }
}
