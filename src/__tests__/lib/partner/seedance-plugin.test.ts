import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { PARTNER_SEEDANCE_TASK_PATH } from '@/lib/partner/native-route';
import { partnerSeedancePlan } from '@/lib/partner/seedance-plan';

function loadPlugin(source: string) {
    return runInNewContext(
        `${source.replace(/^export /gm, '')}\n` +
            '({ meta, native, protocols, extractUsage, extractUsageOnComplete, buildSubmitRequest })',
    );
}

const publicPlugin = loadPlugin(readFileSync('deploy/newapi/llmroute-seedance.js', 'utf8'));
const partnerPlugin = loadPlugin(
    execFileSync(process.execPath, ['scripts/build-partner-seedance-plugin.mjs'], { encoding: 'utf8' }),
);
const model = 'doubao-seedance-2-0-260128';
const content = [{ type: 'video_url', video_url: { url: 'https://media.example.test/reference.mp4' } }];

describe('partner Seedance plugin', () => {
    it('uses distinct native routes and preserves the public and upstream protocols', () => {
        expect(partnerPlugin.meta.key).toBe('llmroute_partner_seedance');
        expect(publicPlugin.meta.key).toBe('llmroute_seedance');
        expect(partnerPlugin.meta.protocols).toEqual(publicPlugin.meta.protocols);
        expect(partnerPlugin.meta.routes.map((route: { path: string }) => route.path)).toEqual([
            PARTNER_SEEDANCE_TASK_PATH,
            `${PARTNER_SEEDANCE_TASK_PATH}/:task_id`,
        ]);
        expect(publicPlugin.meta.routes[0].path).toBe('/api/v3/contents/generations/tasks');
        const req = { model, resolution: '480p', duration: 5, content };
        const { requestBody } = partnerPlugin.native.createTask({ body: { kind: 'json', value: req } });
        const upstream = partnerPlugin.buildSubmitRequest({
            model,
            requestBody,
            baseUrl: 'https://upstream.example.test',
        });
        expect(upstream.url).toBe('https://upstream.example.test/api/v3/contents/generations/tasks');
        expect(upstream.body).toEqual(req);
    });

    it('settles actual usage against submit-time facts even if the supplier delivers another resolution', () => {
        const { requestBody } = partnerPlugin.protocols.openai_video.decodeRequest({
            model,
            body: {
                kind: 'json',
                value: { model, prompt: 'mock', size: '854x480', seconds: 5, metadata: { content } },
            },
        });
        const submission = partnerPlugin.extractUsage({ model, requestBody });
        expect(submission).toMatchObject({ resolution: '480p', video_input: 'video' });
        const completion = {
            status: 'succeeded',
            resolution: '720p',
            usage: { completion_tokens: 100_000, total_tokens: 150_000 },
        };
        const settled = partnerPlugin.extractUsageOnComplete({ model }, {}, completion);
        expect(settled).toEqual({ tokens: 100_000 });
        expect({ ...submission, ...settled }).toEqual({ tokens: 100_000, resolution: '480p', video_input: 'video' });
        expect(publicPlugin.extractUsageOnComplete({ model }, {}, completion)).toEqual({
            tokens: 100_000,
            resolution: '720p',
        });
        expect(
            partnerPlugin.extractUsageOnComplete({ model }, {}, { status: 'failed', usage: completion.usage }),
        ).toEqual({});
    });

    it.each([
        ['doubao-seedance-2-5-260628', '1080p', 30, 1920, 1080],
        ['doubao-seedance-2-0-260128', '1080p', 15, 1920, 1080],
        ['doubao-seedance-2-0-fast-260128', '720p', 15, 1280, 720],
        ['doubao-seedance-2-0-mini-260615', '720p', 15, 1280, 720],
        ['doubao-seedance-flash-261101', '720p', 4, 1280, 720],
    ])(
        'matches both plugin decoders when resolution and duration are omitted for %s',
        (model, resolution, seconds, width, height) => {
            const body = { model, content: [{ type: 'text', text: 'mock' }] };
            for (const ark of [true, false]) {
                const ctx = { model, body: { kind: 'json', value: body } };
                const { requestBody } = ark
                    ? partnerPlugin.native.createTask(ctx)
                    : partnerPlugin.protocols.openai_video.decodeRequest(ctx);
                expect(partnerSeedancePlan(model, body, ark)).toEqual({ resolution, seconds, hasVideo: false });
                expect(partnerPlugin.extractUsage({ model, requestBody })).toEqual({
                    resolution,
                    video_input: 'none',
                    tokens: Math.round((seconds * width * height * 24) / 1024),
                });
            }
        },
    );

    it('applies plugin field precedence and rejects invalid resolution and duration', () => {
        expect(
            partnerSeedancePlan(
                model,
                {
                    resolution: '480p',
                    seconds: 6,
                    duration: 8,
                    metadata: { resolution: '720p', duration: 10, content },
                    size: '4k',
                },
                false,
            ),
        ).toEqual({
            resolution: '480p',
            seconds: 6,
            hasVideo: true,
        });
        expect(partnerSeedancePlan(model, { size: '1280x720', duration: -1, frames: 120 }, false)).toEqual({
            resolution: '720p',
            seconds: 5,
            hasVideo: false,
        });
        expect(partnerSeedancePlan('doubao-seedance-flash-261101', { frames: 120 }, true)?.seconds).toBe(4);
        expect(() => partnerSeedancePlan('doubao-seedance-2-0-fast-260128', { resolution: '1080p' }, true)).toThrow();
        expect(() => partnerSeedancePlan(model, { resolution: null, size: '720p' }, false)).toThrow();
        expect(() => partnerSeedancePlan(model, { duration: -2 }, true)).toThrow();
    });
});
