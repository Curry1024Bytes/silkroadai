import { afterEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { nextProbe, probeSettingsSchema } from './budget';
import { MINUTE, probeWindow, protocolFor, type ProbeTarget } from './plan';
import { executeProbe, probeRequest } from './protocol';

vi.mock('@/lib/db', () => ({ prisma: {} }));
const target: ProbeTarget = {
    groupId: 'a',
    modelId: 'b',
    modelSlug: 'sample',
    groupKey: 'test',
    newapiGroup: 'sample',
    protocol: 'messages',
};
const now = new Date('2026-12-15T03:58:00.000Z');
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});
describe('platform sampling', () => {
    it.each([
        'seed-audio-1.5',
        'gpt-4o-audio-preview',
        'gpt-4o-mini-tts',
        'whisper-1',
        'wan3.0-1080p-官方版',
        'sd-2-fast',
        'doubao-seedance-2-0',
    ])('never charges for %s', (slug) => {
        expect(protocolFor({ slug, vendor: 'openai', modality: 'chat' })).toBeNull();
    });
    it('uses explicit modality exclusions before names and assigns the correct endpoint', () => {
        expect(protocolFor({ slug: 'gpt-4o', vendor: 'openai', modality: 'video' })).toBeNull();
        expect(protocolFor({ slug: 'gpt-image-2', vendor: 'openai', modality: 'chat' })).toBe('images');
        expect(protocolFor({ slug: 'claude-opus', vendor: 'anthropic', modality: 'chat' })).toBe('messages');
        expect(probeRequest('images', 'gpt-image-2').body).toMatchObject({ n: 1, size: '1024x1024', quality: 'low' });
        expect(probeRequest('responses', 'gpt-4o').body).toMatchObject({ max_output_tokens: 32 });
        expect(probeRequest('messages', 'claude').body).toMatchObject({ max_tokens: 32 });
        expect(probeSettingsSchema.safeParse({ enabled: true, budget: 16, accountId: null }).success).toBe(false);
    });
    it('staggered, stable Beijing-hour slots and four image slots per day', () => {
        const slot = probeWindow(target, now);
        expect(slot.slot.toISOString()).toBe('2026-12-15T03:00:00.000Z');
        expect(probeWindow({ ...target, protocol: 'images' }, now).slot.toISOString()).toBe('2026-12-14T22:00:00.000Z');
        expect(probeWindow({ ...target, groupId: 'another' }, now).dueAt).not.toBe(slot.dueAt);
        expect(nextProbe(target, new Date(slot.dueAt - 1))).toBeNull();
        expect(nextProbe(target, new Date(slot.dueAt))?.attempt).toBe(0);
    });
    it('only retries a settled failure once, after five minutes', () => {
        const old = {
            group_id: 'a',
            model_id: 'b',
            slot: probeWindow(target, now).slot,
            started_at: new Date(now.getTime() - 7 * MINUTE),
            finished_at: new Date(now.getTime() - 5 * MINUTE),
            attempt: 0,
            state: 'failed',
            reason: null,
            actual_cny: new Prisma.Decimal(0),
        };
        expect(nextProbe(target, now, old)?.attempt).toBe(1);
        expect(nextProbe(target, now, { ...old, reason: 'http_400' })).toBeNull();
        const rollover = new Date(now.getTime() + 5 * MINUTE);
        const cross = { ...old, finished_at: now };
        expect(nextProbe(target, rollover, cross)).toMatchObject({ attempt: 1, slot: old.slot });
        expect(nextProbe(target, new Date(now.getTime() - 1), old)).toBeNull();
        expect(nextProbe(target, now, { ...old, attempt: 1 })).toBeNull();
        expect(nextProbe(target, now, { ...old, state: 'unknown' })).toBeNull();
        expect(nextProbe(target, new Date(now.getTime() + 3600000), { ...old, actual_cny: null })).toBeNull();
    });
});
const args = { origin: 'https://test.invalid', key: 'fixture', model: 'example', protocol: 'responses' as const };
function sse(events: unknown[]) {
    const response = new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream', 'x-oneapi-request-id': 'rid-1' },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
}
describe('lightweight protocol', () => {
    it('measures the first text delta and uses billed output less hidden reasoning, with no prompt or answer in storage', async () => {
        sse([
            { type: 'response.created' },
            { type: 'response.output_text.delta', delta: 'one' },
            { type: 'response.output_text.delta', delta: ' two' },
            {
                type: 'response.completed',
                response: {
                    status: 'completed',
                    output: [
                        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'one two' }] },
                    ],
                    usage: { output_tokens: 5, output_tokens_details: { reasoning_tokens: 2 } },
                },
            },
        ]);
        const receipt = vi.fn().mockResolvedValue(undefined);
        vi.spyOn(performance, 'now')
            .mockReturnValueOnce(0)
            .mockReturnValueOnce(100)
            .mockReturnValueOnce(300)
            .mockReturnValue(400);
        const result = await executeProbe(args, receipt);
        expect(result).toMatchObject({ state: 'passed', ttft_ms: 100, tps: 10, duration_ms: 400 });
        expect(receipt).toHaveBeenCalledWith({ requestId: 'rid-1', proxyRetried: false });
        expect(JSON.stringify(result)).not.toContain('one two');
    });
    it('does not invent throughput for a single text chunk', async () => {
        sse([
            { type: 'message_start', message: { id: 'msg-abc' } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'one' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
            { type: 'message_stop' },
        ]);
        expect(await executeProbe({ ...args, protocol: 'messages' }, async () => {})).toMatchObject({
            state: 'passed',
            tps: null,
        });
    });
    it('does not follow image links or accept an empty success envelope', async () => {
        const send = vi
            .fn()
            .mockResolvedValueOnce(Response.json({ data: [{ url: 'https://media.invalid/p.png' }] }))
            .mockResolvedValueOnce(Response.json({ data: [] }));
        vi.stubGlobal('fetch', send);
        expect(await executeProbe({ ...args, protocol: 'images' }, async () => {})).toMatchObject({
            state: 'passed',
            ttft_ms: null,
            tps: null,
        });
        expect(await executeProbe({ ...args, protocol: 'images' }, async () => {})).toMatchObject({ state: 'failed' });
        expect(send).toHaveBeenCalledTimes(2);
    });
    it('keeps timeouts and incomplete streams indeterminate and never repeats a dispatch', async () => {
        sse([{ type: 'response.output_text.delta', delta: 'text' }]);
        expect((await executeProbe(args, async () => {})).state).toBe('unknown');
        const send = vi.fn().mockRejectedValue(new Error('timeout'));
        vi.stubGlobal('fetch', send);
        expect((await executeProbe(args, async () => {})).state).toBe('unknown');
        expect(send).toHaveBeenCalledTimes(1);
    });
});
