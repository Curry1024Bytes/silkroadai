import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const source = readFileSync('deploy/newapi/aigas-audio.mjs', 'utf8');
const plugin = runInNewContext(
    source.replace(/^export /gm, '') +
        '\n({ meta, native, buildSubmitRequest, parseSubmitResponse, buildQueryRequest, parseTaskResult,' +
        ' extractUsage, listArtifacts, buildContentRequest })',
);
const model = 'seed-audio-1.5';
const baseUrl = 'https://www.aigasapi.com';
const context = { model, baseUrl, apiKey: 'fixture-key', publicTaskId: 'task_public-id' };

function decode(value: Record<string, unknown>) {
    return plugin.native.decodeSubmit({ body: { kind: 'json', value } });
}

describe('AIGAS Seed Audio task plugin', () => {
    it('registers native create and query paths and a per-call usage fact', () => {
        expect(plugin.meta).toMatchObject({
            key: 'aigas-audio',
            baseUrl,
            models: [model],
            fetchMode: 'per_task',
            usageSchema: { calls: { type: 'number', unit: 'count' } },
            routes: [
                { method: 'POST', path: '/v1/audio/generations', type: 'submit', models: [model] },
                { method: 'GET', path: '/v1/audio/generations/:task_id', type: 'query' },
            ],
        });
    });

    it('validates reference limits and the image-only rule', () => {
        const image = { type: 'image', role: 'reference', url: 'https://assets.example.com/image.png' };
        const video = { type: 'video', role: 'reference', url: 'https://assets.example.com/reference.mp4' };
        const audio = { type: 'audio', role: 'reference', url: 'https://assets.example.com/reference.mp3' };

        expect(decode({ model, prompt: 'A quiet soundscape', references: [image] }).requestBody.references).toEqual([
            image,
        ]);
        expect(
            decode({ model, prompt: 'Match the rhythm', references: [video, ...Array(6).fill(audio)] }),
        ).toMatchObject({ kind: 'submit', model });
        expect(() => decode({ model, prompt: 'Invalid mix', references: [image, audio] })).toThrow('used alone');
        expect(() => decode({ model, prompt: 'Too many images', references: [image, image] })).toThrow(
            'Too many image',
        );
        expect(() => decode({ model, prompt: 'Too many audio clips', references: Array(7).fill(audio) })).toThrow(
            'Too many audio',
        );
        expect(() =>
            decode({
                model,
                prompt: 'Bad URL',
                references: [{ ...audio, url: 'https://user:pass@example.com/a.mp3' }],
            }),
        ).toThrow('public HTTP(S) URL');
        expect(() => decode({ model, prompt: 'Bad role', references: [{ ...audio, role: 'source' }] })).toThrow(
            'public HTTP(S) URL',
        );
        for (const url of [
            'http://localhost/audio.mp3',
            'http://internal.example.local/audio.mp3',
            'http://@assets.example.com/audio.mp3',
            'http://127.0.0.1/audio.mp3',
            'http://10.0.0.8/audio.mp3',
            'http://2130706433/audio.mp3',
            'http://0x7f.0.0.1/audio.mp3',
            'http://[::1]/audio.mp3',
            'http://[fd00::1]/audio.mp3',
            'http://[2001:db8::1]/audio.mp3',
            'http://[::ffff:127.0.0.1]/audio.mp3',
            'http://assets.example.com:65536/audio.mp3',
            'http://assets.example.com./audio.mp3 ',
            'file:///tmp/audio.mp3',
        ]) {
            expect(() => decode({ model, prompt: 'Bad reference URL', references: [{ ...audio, url }] })).toThrow(
                'public HTTP(S) URL',
            );
        }
    });

    it('submits the documented body and uses a gateway-scoped idempotency key', () => {
        const intent = decode({
            model,
            prompt: 'A quiet soundscape',
            out_task_id: 'customer-id',
            references: [{ type: 'audio', role: 'reference', url: 'https://assets.example.com/reference.mp3' }],
        });
        expect(plugin.buildSubmitRequest({ ...context, requestBody: intent.requestBody })).toEqual({
            url: `${baseUrl}/v1/audio/generations`,
            method: 'POST',
            headers: { Authorization: 'Bearer fixture-key', 'Content-Type': 'application/json' },
            body: {
                model,
                prompt: 'A quiet soundscape',
                references: [{ type: 'audio', role: 'reference', url: 'https://assets.example.com/reference.mp3' }],
                out_task_id: 'llmroute-task_public-id',
            },
        });
        expect(plugin.extractUsage({})).toEqual({ calls: 1 });
        expect(() =>
            plugin.buildSubmitRequest({
                ...context,
                baseUrl: 'https://other.example.test',
                requestBody: intent.requestBody,
            }),
        ).toThrow('Set the AIGAS API address');
    });

    it('polls the upstream task, reports terminal states, and proxies audio or video artifacts', () => {
        const submitted = plugin.parseSubmitResponse({}, { body: { id: 'aigas-task-1', status: 'queued' } });
        expect(submitted).toEqual({
            taskId: 'aigas-task-1',
            taskData: { id: 'aigas-task-1', status: 'queued' },
        });
        expect(plugin.native.renderSubmit({}, { task_id: 'task_public-id', data: submitted.taskData })).toEqual({
            id: 'task_public-id',
            status: 'queued',
        });
        expect(plugin.buildQueryRequest({ ...context, taskId: 'task/with space' })).toEqual({
            url: `${baseUrl}/v1/audio/generations/task%2Fwith%20space`,
            method: 'GET',
            headers: { Authorization: 'Bearer fixture-key' },
        });
        expect(plugin.parseTaskResult({}, { status: 'queued' })).toEqual({ status: 'QUEUED' });
        expect(plugin.parseTaskResult({}, { status: 'in_progress' })).toEqual({ status: 'IN_PROGRESS' });
        expect(plugin.parseTaskResult({}, { status: 'failed', error: { message: 'Rejected input' } })).toEqual({
            status: 'FAILURE',
            reason: 'Rejected input',
        });
        expect(plugin.parseTaskResult({}, { status: 'completed' })).toEqual({ status: 'UNKNOWN' });
        expect(
            plugin.native.renderTask(
                { artifacts: {} },
                { task_id: 'task_public-id', status: 'SUCCESS', data: { id: 'aigas-private-id', status: 'completed' } },
            ),
        ).toEqual({ id: 'task_public-id', status: 'completed' });

        const wavUrl = 'https://media.example.com/result.wav?signature=abc';
        const wavTask = plugin.parseTaskResult({}, { status: 'completed', url: wavUrl });
        expect(wavTask).toEqual({
            status: 'SUCCESS',
            state: { url: wavUrl, type: 'audio', mimeType: 'audio/wav' },
        });
        expect(plugin.listArtifacts({ status: 'SUCCESS', data: { url: wavUrl }, state: wavTask.state })).toEqual([
            { key: 'audio', type: 'audio', mimeType: 'audio/wav' },
        ]);
        expect(
            plugin.native.renderTask(
                { artifacts: {} },
                { task_id: 'task_public-id', status: 'IN_PROGRESS', data: { status: 'in_progress', url: wavUrl } },
            ),
        ).toEqual({ id: 'task_public-id', status: 'in_progress' });
        expect(
            plugin.native.renderTask(
                { artifacts: {} },
                {
                    task_id: 'task_public-id',
                    status: 'FAILURE',
                    fail_reason: 'Task polling failed',
                    data: { status: 'failed', url: wavUrl },
                },
            ),
        ).toEqual({ id: 'task_public-id', status: 'failed', error: { message: 'Task polling failed' } });

        const audioUrl = 'https://media.example.com/result.mp3';
        const audioTask = {
            task_id: 'task_public-id',
            status: 'SUCCESS',
            data: { status: 'completed', url: audioUrl, mime_type: 'audio/mpeg' },
            state: { url: audioUrl, type: 'audio' },
        };
        expect(plugin.listArtifacts(audioTask)).toEqual([{ key: 'audio', type: 'audio', mimeType: 'audio/mpeg' }]);
        expect(
            plugin.buildContentRequest({
                ...context,
                ...audioTask,
                artifactKey: 'audio',
                clientRequest: { method: 'HEAD' },
            }),
        ).toEqual({ url: audioUrl, method: 'HEAD', credentialless: true });
        expect(
            plugin.native.renderTask({ artifacts: { audio: { url: 'https://gateway.example.com/audio' } } }, audioTask),
        ).toEqual({ id: 'task_public-id', status: 'completed', url: 'https://gateway.example.com/audio' });

        const videoUrl = 'https://media.example.com/result.mp4';
        const videoTask = plugin.parseTaskResult({}, { status: 'completed', url: videoUrl });
        expect(videoTask).toEqual({
            status: 'SUCCESS',
            state: { url: videoUrl, type: 'video', mimeType: 'video/mp4' },
        });
        expect(plugin.listArtifacts({ status: 'SUCCESS', data: { url: videoUrl }, state: videoTask.state })).toEqual([
            { key: 'video', type: 'video', mimeType: 'video/mp4' },
        ]);

        const movUrl = 'https://media.example.com/result.mov';
        expect(
            plugin.listArtifacts({ status: 'SUCCESS', data: { url: movUrl }, state: { url: movUrl, type: 'video' } }),
        ).toEqual([{ key: 'video', type: 'video', mimeType: 'video/quicktime' }]);
    });
});
