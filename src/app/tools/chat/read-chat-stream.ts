/** The toolkit uses the OpenAI-compatible stream, including error frames emitted by the Portal SSE guard. */
export function chatErrorMessage(payload: unknown): string | undefined {
    if (!payload || typeof payload !== 'object') return undefined;
    const { error, message } = payload as { error?: unknown; message?: unknown };
    if (typeof error === 'string' && error) return error;
    if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string')
        return error.message;
    return typeof message === 'string' && message ? message : undefined;
}

export async function readChatStream(
    response: Response,
    onContent: (text: string) => void,
    interruptedMessage: string,
): Promise<string> {
    let content = '';
    let finished = false;
    let finishReason: string | null = null;

    // Some compatible providers return a JSON response even when stream:true was requested.
    if (response.headers.get('content-type')?.includes('application/json')) {
        const payload = await response.json();
        const error = chatErrorMessage(payload);
        if (error || payload?.choices?.[0]?.finish_reason === 'error') throw new Error(error || interruptedMessage);
        const text = payload?.choices?.[0]?.message?.content;
        if (typeof text === 'string') onContent(text);
        return typeof text === 'string' ? text : '';
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error(interruptedMessage);
    const decoder = new TextDecoder();
    let buffer = '';

    const processLine = (line: string) => {
        const trimmed = line.trimStart();
        if (!trimmed.startsWith('data:')) return;
        const data = trimmed.slice(5).trim();
        if (data === '[DONE]') {
            finished = true;
            return;
        }
        if (!data) return;
        let payload;
        try {
            payload = JSON.parse(data);
        } catch {
            // Ignore comments and malformed data frames, including guard-recovered partial frames.
            return;
        }
        const choice = payload?.choices?.[0];
        const error = chatErrorMessage(payload);
        if (error || choice?.finish_reason === 'error') throw new Error(error || interruptedMessage);
        if (typeof choice?.delta?.content === 'string') {
            content += choice.delta.content;
            onContent(content);
        }
        if (typeof choice?.finish_reason === 'string') finishReason = choice.finish_reason;
    };

    try {
        while (!finished) {
            const { value, done } = await reader.read();
            buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) {
                processLine(line);
                if (finished) break;
            }
            if (done) {
                if (!finished) processLine(buffer);
                break;
            }
        }
    } finally {
        void reader.cancel().catch(() => {});
        reader.releaseLock();
    }
    if (!finished && !finishReason) throw new Error(interruptedMessage);
    return content;
}
