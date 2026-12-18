import 'server-only';
import { readQualityStream, streamEvents, type QualityProbeReceipt } from '@/lib/model-quality/protocol';
import type { ProbeProtocol } from './plan';

const prompt = 'Reply with the English words for the numbers one through ten, separated by spaces.';
const DEFAULT_OUTPUT_LIMIT = 32;
// Some Claude routes stop at max_tokens before emitting any text with a 32-token cap.
const MESSAGES_OUTPUT_LIMIT = 256;
const messageStopReasons = new Set([
    'end_turn',
    'max_tokens',
    'stop_sequence',
    'tool_use',
    'pause_turn',
    'refusal',
    'model_context_window_exceeded',
]);
export const PROBE_TIMEOUT_MS = 180_000;

export function probeRequest(protocol: ProbeProtocol, model: string) {
    const messages = [{ role: 'user', content: prompt }];
    switch (protocol) {
        case 'images':
            return {
                path: 'images/generations',
                body: {
                    model,
                    prompt: 'A single blue square centered on a white background.',
                    n: 1,
                    size: '1024x1024',
                    quality: 'low',
                },
            };
        case 'embeddings':
            return { path: 'embeddings', body: { model, input: 'blue square' } };
        case 'responses':
            return {
                path: protocol,
                body: { model, input: prompt, stream: true, store: false, max_output_tokens: DEFAULT_OUTPUT_LIMIT },
            };
        case 'messages':
            return { path: protocol, body: { model, messages, stream: true, max_tokens: MESSAGES_OUTPUT_LIMIT } };
        case 'chat':
            return {
                path: 'chat/completions',
                body: {
                    model,
                    messages,
                    stream: true,
                    max_tokens: DEFAULT_OUTPUT_LIMIT,
                    stream_options: { include_usage: true },
                },
            };
    }
}

function obj(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}
function first(value: unknown) {
    return obj(Array.isArray(value) ? value[0] : null);
}

async function validResult(response: Response, protocol: ProbeProtocol) {
    if (!response.body || !response.headers.get('content-type')?.includes('application/json')) return false;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 12 * 1024 * 1024) {
            await reader.cancel();
            return false;
        }
        chunks.push(value);
    }
    const payload = obj(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (payload.error) return false;
    const item = first(payload.data);
    if (protocol === 'embeddings')
        return Array.isArray(item.embedding) && item.embedding.length > 0 && item.embedding.every(Number.isFinite);
    // Do not follow or persist returned URLs or inline assets.
    return (
        (typeof item.b64_json === 'string' &&
            /^(iVBOR|\/9j\/|UklGR)/.test(item.b64_json) &&
            item.b64_json.length > 64) ||
        (typeof item.url === 'string' && /^https:\/\/[^\s/]+\//.test(item.url))
    );
}

type Result = {
    state: 'passed' | 'failed' | 'unknown';
    reason: string | null;
    duration_ms: number;
    ttft_ms: number | null;
    tps: number | null;
};
export async function executeProbe(
    args: { id: string; origin: string; key: string; model: string; protocol: ProbeProtocol },
    onReceipt: (receipt: QualityProbeReceipt) => Promise<void>,
): Promise<Result> {
    const { origin, key, protocol, model } = args;
    const { path, body } = probeRequest(protocol, model);
    const stream = protocol !== 'images' && protocol !== 'embeddings';
    let firstAt: number | undefined;
    let lastAt: number | undefined;
    let tokens = 0;
    let reasoning = 0;
    let messageStarted = false;
    let messageStopped = false;
    let stopReason: string | null = null;
    let visibleChars = 0;
    const openBlocks = new Set<number>();
    let response: Response | undefined;
    const start = performance.now();
    function result(state: Result['state'], reason: string | null = null): Result {
        const measured = state === 'passed' && firstAt !== undefined;
        const elapsed = lastAt !== undefined && firstAt !== undefined ? lastAt - firstAt : 0;
        return {
            state,
            reason,
            duration_ms: Math.round(performance.now() - start),
            ttft_ms: measured ? Math.round(firstAt! - start) : null,
            tps:
                measured && elapsed >= 1 && tokens - reasoning > 1
                    ? Math.round(((tokens - reasoning - 1) * 100000) / elapsed) / 100
                    : null,
        };
    }
    function observe(event: Record<string, unknown>) {
        const delta = obj(event.delta);
        const chunk =
            event.type === 'response.output_text.delta'
                ? event.delta
                : delta.type === 'text_delta'
                  ? delta.text
                  : event.type === 'content_block_start'
                    ? obj(event.content_block).text
                    : obj(first(event.choices).delta).content;
        if (typeof chunk === 'string' && chunk.length) {
            lastAt = performance.now();
            firstAt ??= lastAt;
            visibleChars += chunk.length;
        }
        if (protocol === 'messages') {
            if (event.type === 'message_start') messageStarted = true;
            if (event.type === 'message_stop') messageStopped = true;
            if (event.type === 'message_delta' && typeof delta.stop_reason === 'string' && delta.stop_reason) {
                stopReason = messageStopReasons.has(delta.stop_reason) ? delta.stop_reason : 'other';
            }
            if (typeof event.index === 'number' && Number.isSafeInteger(event.index) && event.index >= 0) {
                if (event.type === 'content_block_start') openBlocks.add(event.index);
                if (event.type === 'content_block_stop') openBlocks.delete(event.index);
            }
        }
        const usage = obj(event.usage ?? obj(event.response).usage);
        const count = usage.output_tokens ?? usage.completion_tokens;
        if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0) tokens = count;
        const hidden = obj(usage.output_tokens_details ?? usage.completion_tokens_details).reasoning_tokens;
        if (typeof hidden === 'number' && Number.isSafeInteger(hidden) && hidden >= 0) reasoning = hidden;
    }
    try {
        response = await fetch(`${origin}/v1/${path}`, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            headers: {
                'Content-Type': 'application/json',
                Accept: stream ? 'text/event-stream' : 'application/json',
                ...(protocol === 'messages'
                    ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
                    : { Authorization: `Bearer ${key}` }),
            },
            body: JSON.stringify(body),
        });
        const id = response.headers.get('x-oneapi-request-id');
        const receipt = onReceipt({
            requestId: id && /^[a-zA-Z0-9_-]{1,160}$/.test(id) ? id : null,
            proxyRetried:
                response.headers.has('x-silkroadai-failover') || response.headers.has('x-silkroadai-stream-failover'),
        }).catch(() => false);
        try {
            if (!response.ok)
                return result(
                    [408, 502, 504, 524].includes(response.status) ? 'unknown' : 'failed',
                    `http_${response.status}`,
                );
            if (!stream)
                return (await validResult(response, protocol)) ? result('passed') : result('failed', 'invalid_result');
            if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream'))
                return result('failed', 'invalid_stream');
            if (protocol === 'chat') {
                let completed = false;
                for await (const event of streamEvents(response.body)) {
                    if (event.error) return result('failed', 'upstream_error');
                    observe(event);
                    if (first(event.choices).finish_reason === 'stop') completed = true;
                }
                return completed && firstAt !== undefined ? result('passed') : result('unknown', 'stream_interrupted');
            }
            const outcome = await readQualityStream(protocol, 'reasoning', response.body, observe);
            if (outcome.state === 'completed') return result('passed');
            if (protocol === 'messages') {
                console.warn('[platform-probes] incomplete messages stream', {
                    id: args.id,
                    reason: outcome.reason,
                    messageStarted,
                    messageStopped,
                    stopReason,
                    openBlocks: openBlocks.size,
                    visibleChars,
                    outputTokens: tokens,
                });
            }
            return result(outcome.reason === 'stream_interrupted' ? 'unknown' : 'failed', outcome.reason);
        } finally {
            await receipt;
        }
    } catch {
        return result('unknown', 'request_interrupted');
    } finally {
        if (response && !response.bodyUsed) void response.body?.cancel().catch(() => {});
    }
}
