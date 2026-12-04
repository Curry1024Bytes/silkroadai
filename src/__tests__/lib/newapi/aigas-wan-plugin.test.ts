import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const source = readFileSync('deploy/newapi/aigas-wan.mjs', 'utf8');
const plugin = runInNewContext(
    source.replace(/^export /gm, '') +
        '\n({ meta, protocols, buildSubmitRequest, parseSubmitResponse, buildQueryRequest, parseTaskResult,' +
        ' extractUsage, extractUsageOnComplete, listArtifacts, buildContentRequest })',
);
const model = 'wan3.0-480p-官方版';
const baseUrl = 'https://www.aigasapi.com';
const context = { model, baseUrl, apiKey: 'fixture-key', publicTaskId: 'task_public-id' };
const requestBody = { prompt: 'Wind through a field', duration: 5 };
const models = [
    ['wan3.0-480p-官方版', '480p'],
    ['wan3.0-720p-官方版', '720p'],
    ['wan3.0-1080p-官方版', '1080p'],
    ['wan3.0-480p-prime-官方版', '480p'],
    ['wan3.0-720p-prime-官方版', '720p'],
    ['wan3.0-1080p-prime-官方版', '1080p'],
];

function decode(value: Record<string, unknown>, name = model) {
    return plugin.protocols.openai_video.decodeRequest({ model: name, body: { kind: 'json', value } });
}

describe('AIGAS Wan 3.0 task plugin', () => {
    it('declares only the six exact supplier models and a numeric seconds fact', () => {
        expect(plugin.meta).toMatchObject({
            key: 'aigas-wan',
            models: models.map(([name]) => name),
            protocols: ['openai_video'],
            usageSchema: { seconds: { type: 'number', unit: 'second' } },
        });
    });

    it.each(models)('fixes %s at %s on the AIGAS OpenAI-compatible route', (name, resolution) => {
        const ctx = { ...context, model: name };
        const intent = decode({ ...requestBody, out_task_id: 'untrusted-task-id' }, name);
        expect(plugin.buildSubmitRequest({ ...ctx, requestBody: intent.requestBody })).toEqual({
            url: `${baseUrl}/v1/videos`,
            method: 'POST',
            headers: { Authorization: 'Bearer fixture-key', 'Content-Type': 'application/json' },
            body: { model: name, ...requestBody, resolution, out_task_id: 'llmroute-task_public-id' },
        });
        expect(plugin.extractUsage({ ...ctx, requestBody: intent.requestBody })).toEqual({ seconds: 5 });
        expect(() => decode({ ...requestBody, resolution: '4k' }, name)).toThrow(`resolution must be ${resolution}`);
    });

    it('validates duration and documented reference modes before building a request', () => {
        const firstFrame = { type: 'image', role: 'first_frame', url: 'https://example.test/start.png' };
        const lastFrame = { type: 'image', role: 'last_frame', url: 'https://example.test/end.png' };
        const audio = { type: 'audio', role: 'reference', url: 'https://example.test/audio.mp3' };
        expect(
            decode({ ...requestBody, duration: undefined, seconds: '30', references: [firstFrame, lastFrame] })
                .requestBody,
        ).toMatchObject({ duration: 30, references: [firstFrame, lastFrame] });
        expect(decode({ ...requestBody, duration: 4, references: [audio] }).requestBody).toMatchObject({
            duration: 4,
            references: [audio],
        });
        expect(() => decode({ ...requestBody, duration: 3 })).toThrow('duration must be 4 to 30 seconds');
        expect(() => decode({ ...requestBody, duration: 31 })).toThrow('duration must be 4 to 30 seconds');
        expect(() => decode({ ...requestBody, seconds: 6 })).toThrow('duration and seconds must match');
        expect(() => decode({ ...requestBody, references: [lastFrame] })).toThrow('first frame');
        expect(() => decode({ ...requestBody, references: [audio], images: [] })).toThrow('Use references');
        expect(() => decode({ ...requestBody, videos: Array(6).fill('https://example.test/ref.mp4') })).toThrow();
        expect(() => decode({ ...requestBody, watermark: true })).toThrow('does not support watermark');
    });

    it('uses the dedicated upstream host, encodes query IDs, and keeps bearer credentials off external artifacts', () => {
        expect(() =>
            plugin.buildSubmitRequest({ ...context, baseUrl: 'https://other.example.test', requestBody }),
        ).toThrow('Set the AIGAS API address');
        expect(plugin.parseSubmitResponse({}, { body: { task_id: 'upstream/wan' } })).toMatchObject({
            taskId: 'upstream/wan',
        });
        expect(plugin.buildQueryRequest({ ...context, taskId: 'upstream/wan' })).toEqual({
            url: `${baseUrl}/v1/videos/upstream%2Fwan`,
            method: 'GET',
            headers: { Authorization: 'Bearer fixture-key' },
        });

        const url = 'https://media.example.test/result.mp4';
        const body = { status: 'completed', seconds: '9', metadata: { url } };
        const task = plugin.parseTaskResult({}, body);
        expect(task).toEqual({ status: 'SUCCESS', state: { videoUrl: url } });
        expect(plugin.listArtifacts(task)).toEqual([{ key: 'video', type: 'video' }]);
        expect(
            plugin.buildContentRequest({
                ...context,
                ...task,
                artifactKey: 'video',
                clientRequest: { method: 'HEAD' },
            }),
        ).toEqual({ method: 'HEAD', url, credentialless: true });
    });

    it('uses documented valid output seconds on completion and leaves the reservation for absent usage', () => {
        for (const seconds of [4, '9', 30]) {
            expect(plugin.extractUsageOnComplete({}, {}, { status: 'completed', seconds })).toEqual({
                seconds: Number(seconds),
            });
        }
        for (const seconds of [null, true, {}, '9 s', 3, 31, 6.5]) {
            expect(plugin.extractUsageOnComplete({}, {}, { status: 'completed', seconds })).toEqual({});
        }
        expect(plugin.extractUsageOnComplete({}, {}, { status: 'failed', seconds: 9 })).toEqual({});
        expect(plugin.extractUsageOnComplete({}, {}, { status: 'in_progress', seconds: 9 })).toEqual({});
    });
});
