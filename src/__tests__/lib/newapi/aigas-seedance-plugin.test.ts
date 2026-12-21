import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const source = readFileSync('deploy/newapi/aigas-seedance.mjs', 'utf8');
const plugin = runInNewContext(
    source.replace(/^export /gm, '') +
        '\n({ meta, protocols, buildSubmitRequest, extractUsage, extractUsageOnComplete })',
);
const callPlugin = runInNewContext(
    readFileSync('deploy/newapi/aigas-seedance-per-call.mjs', 'utf8').replace(/^export /gm, '') +
        '\n({ meta, protocols, buildSubmitRequest, extractUsage, extractUsageOnComplete })',
);
const baseUrl = 'https://www.aigasapi.com';
const perSecondCatalog = [
    'sd-2-fast-480',
    'sd-2-fast-480-novideo',
    'sd-2-fast-720',
    'sd-2-fast-720-novideo',
    'sd-2-mini-480',
    'sd-2-mini-480-novideo',
    'sd-2-mini-720',
    'sd-2-mini-720-novideo',
    'sd-2-vip-1080',
    'sd-2-vip-1080-novideo',
    'sd-2-vip-480',
    'sd-2-vip-480-novideo',
    'sd-2-vip-4k',
    'sd-2-vip-4k-novideo',
    'sd-2-vip-720',
    'sd-2-vip-720-novideo',
    'sd-2.0-fast-官方版-480p',
    'sd-2.0-fast-官方版-720p',
    'sd-2.0-mini-官方版-480p',
    'sd-2.0-mini-官方版-720p',
    'sd-2.0-官方版-480p',
    'sd-2.0-官方版-720p',
    'sd-2.5-1080P',
    'sd-2.5-1080P-novideo',
    'sd-2.5-480P',
    'sd-2.5-480P-novideo',
    'sd-2.5-480P-限时特价',
    'sd-2.5-4K-novideo',
    'sd-2.5-4k',
    'sd-2.5-720P',
    'sd-2.5-720P-novideo',
    'sd-2.5-720P-限时特价',
    'sd-2.5-flash-480-novideo',
    'sd-2.5-flash-480P',
    'sd-2.5-官方版-1080p',
    'sd-2.5-官方版-480p',
    'sd-2.5-官方版-720p',
    'sd-2.6-1080',
    'sd-2.6-1080-novideo',
    'sd-2.6-4k',
    'sd-2.6-4k-novideo',
    'sd-2.6-720',
    'sd-2.6-720-novideo',
    'sd-2.6-flash-1080',
    'sd-2.6-flash-1080-novideo',
    'sd-2.6-flash-720',
    'sd-2.6-flash-720-novideo',
];
const perRequestCatalog = [
    'sd-2.0-720-900',
    'sd-2.0-720P-官转版',
    'sd-2.5-480-fixed',
    'sd-2.5-720-301010vip',
    'sd-2.5-flash-720anci',
    'sd-2.6-flash-720-fixed',
];
const expansionPerSecond = {
    'sd-2-vip-1080-novideo': '1080p',
    'sd-2-vip-4k-novideo': '720p',
    'sd-2.5-4K-novideo': '4k',
    'sd-2.5-官方版-1080p': '1080p',
    'sd-2.6-1080': '1080p',
    'sd-2.6-1080-novideo': '1080p',
    'sd-2.6-4k': '4k',
    'sd-2.6-4k-novideo': '4k',
    'sd-2.6-720': '720p',
    'sd-2.6-720-novideo': '720p',
    'sd-2.6-flash-1080': '1080p',
    'sd-2.6-flash-1080-novideo': '1080p',
    'sd-2.6-flash-720': '720p',
    'sd-2.6-flash-720-novideo': '720p',
} as const;

function decode(model: string, value: Record<string, unknown>) {
    const target = perRequestCatalog.includes(model) ? callPlugin : plugin;
    return target.protocols.openai_video.decodeRequest({ model, body: { kind: 'json', value } });
}

describe('AIGAS Seedance task plugin', () => {
    it('matches the full 47 per-second + 6 per-request public catalog exactly', () => {
        const declared = new Set(plugin.meta.models as string[]);
        expect(perSecondCatalog).toHaveLength(47);
        expect(perRequestCatalog).toHaveLength(6);
        expect([...declared].sort()).toEqual([...perSecondCatalog].sort());
        expect(plugin.meta.usageProfiles).toBeUndefined();
        expect([...callPlugin.meta.models].sort()).toEqual([...perRequestCatalog].sort());
        expect(new Set([...declared, ...callPlugin.meta.models]).size).toBe(53);
        for (const model of [...perRequestCatalog, 'sd-2.5-flash-720P', 'sd-2.5-flash-720-novideo']) {
            expect(() => plugin.extractUsage({ model, requestBody: { prompt: 'test', duration: 15 } })).toThrow(
                'Unsupported',
            );
        }
    });

    it('adds 14 missing per-second IDs without changing their seconds usage profile', () => {
        const declared = new Set(plugin.meta.models as string[]);
        expect(Object.keys(expansionPerSecond)).toHaveLength(14);
        for (const [model, resolution] of Object.entries(expansionPerSecond)) {
            expect(declared.has(model)).toBe(true);
            const { requestBody } = decode(model, { model, prompt: 'test', seconds: '5', watermark: true });
            expect(requestBody).toEqual({ model, prompt: 'test', resolution, duration: 5, watermark: true });
            expect(plugin.extractUsage({ model, requestBody })).toEqual({ seconds: 5 });
            expect(plugin.extractUsage({ model, requestBody: { prompt: 'test', resolution, duration: 5 } })).toEqual({
                seconds: 5,
            });
        }
        expect(plugin.meta.usageSchema).toMatchObject({ seconds: { type: 'number', unit: 'second' } });
    });

    it.each(['sd-2-mini-720', 'sd-2.6-flash-720'])('rejects ambiguous fields before charging for %s', (model) => {
        const url = 'https://example.test/image.png';
        const valid = { model, prompt: 'test', duration: '5', seconds: 5, images: [url] };
        expect(decode(model, valid).requestBody).toEqual({
            model,
            prompt: 'test',
            duration: 5,
            resolution: '720p',
            images: [url],
        });
        for (const invalid of [
            { model: 'sd-2-fast-720' },
            { duration: [5] },
            { seconds: [5] },
            { seconds: '5.0' },
            { seconds: 4 },
            { images: [''] },
            { videos: [false] },
            { audios: ['   '] },
            { references: [{ type: 'image', url }] },
            { images: undefined, references: [{ type: ['image'], url }] },
            { images: undefined, references: [{ type: 'image', url: '  ' }] },
            { images: undefined, references: [{ type: 'constructor', url }] },
            { aspect_ratio: '2:1' },
            { watermark: 'false' },
        ]) {
            const requestBody = { ...valid, ...invalid };
            expect(() => decode(model, requestBody)).toThrow();
            expect(() => plugin.extractUsage({ model, requestBody })).toThrow();
        }
    });

    it('rejects inherited names and malformed completion seconds', () => {
        for (const model of ['constructor', 'toString', '__proto__']) {
            expect(() => decode(model, { prompt: 'test', duration: 5 })).toThrow('Unsupported');
        }
        for (const seconds of [[5], '5.1', 31, true]) {
            expect(plugin.extractUsageOnComplete({}, {}, { status: 'completed', seconds })).toEqual({});
        }
        expect(plugin.extractUsageOnComplete({}, {}, { status: 'completed', seconds: '5' })).toEqual({ seconds: 5 });
    });

    it.each(['queued', 'in_progress', 'failed', 'unknown'])('ignores final usage on a %s poll', (status) => {
        const body = { status, seconds: 5 };
        expect(plugin.extractUsageOnComplete({}, {}, body)).toEqual({});
        expect(callPlugin.extractUsageOnComplete({}, {}, body)).toEqual({});
    });

    it('honors the gateway status when it settles without a poll body or rejects a result', () => {
        const failed = { status: 'FAILURE' };
        const completed = { status: 'completed', seconds: 5 };
        expect(plugin.extractUsageOnComplete({}, failed, completed)).toEqual({});
        expect(callPlugin.extractUsageOnComplete({}, failed, completed)).toEqual({});
        expect(callPlugin.extractUsageOnComplete({}, failed)).toEqual({});
        expect(callPlugin.extractUsageOnComplete({}, { status: 'SUCCESS' })).toEqual({ calls: 1 });
    });

    it('applies the exact seconds SKU limits for wide video, watermark and video references', () => {
        const body = { prompt: 'test', duration: 5, aspect_ratio: '21:9', watermark: true };
        expect(decode('sd-2.5-官方版-1080p', body).requestBody).toMatchObject(body);
        expect(() => decode('sd-2.5-官方版-720p', { ...body, watermark: false })).toThrow('aspect ratio');
        expect(() => decode('sd-2.5-flash-480P', body)).toThrow('watermark');
        const references = [{ type: 'video', url: 'https://example.test/ref.mp4' }];
        for (const model of ['sd-2-vip-1080', 'sd-2-vip-4k', 'sd-2.5-4k', 'sd-2-mini-720-novideo']) {
            expect(() => decode(model, { ...body, references })).toThrow('Video references');
        }
        expect(decode('sd-2.6-flash-720', { ...body, references }).requestBody.references).toEqual(references);
        expect(() => decode('sd-2.6-flash-720', { ...body, references: Array(6).fill(references[0]) })).toThrow(
            'Reference count exceeds',
        );
    });

    it('declares per-request usage metadata and settles one call for each of six fixed-price models', () => {
        expect(callPlugin.meta.usageSchema).toMatchObject({ calls: { type: 'number', unit: 'count' } });
        for (const model of perRequestCatalog) {
            const requestBody = {
                prompt: 'test',
                duration: model === 'sd-2.0-720-900' ? 15 : 5,
                resolution: model === 'sd-2.5-480-fixed' ? '480p' : '720p',
                ...(model === 'sd-2.0-720-900' ? { images: ['https://example.test/ref.png'] } : {}),
            };
            expect(decode(model, requestBody).requestBody.model).toBe(model);
            expect(callPlugin.extractUsage({ model, requestBody })).toEqual({ calls: 1 });
            expect(callPlugin.extractUsageOnComplete({ model, upstreamModel: model }, {}, { seconds: 5 })).toEqual({
                calls: 1,
            });
        }
    });

    it('validates expanded SKU constraints and builds exact AIGAS task requests', () => {
        const model = 'sd-2.5-720-301010vip';
        const request = { prompt: 'test', duration: 5, resolution: '1080p' };
        const intent = decode(model, request);
        expect(intent.requestBody).toEqual({ ...request, model });
        expect(
            callPlugin.buildSubmitRequest({
                model,
                baseUrl,
                apiKey: 'fixture-key',
                publicTaskId: 'task_public-id',
                requestBody: intent.requestBody,
            }),
        ).toMatchObject({
            url: `${baseUrl}/v1/videos`,
            method: 'POST',
            body: { ...request, model, out_task_id: 'llmroute-task_public-id' },
        });
        expect(() => decode(model, { ...request, resolution: '4k' })).toThrow('resolution must be 720p or 1080p');
        expect(() =>
            decode('sd-2.6-flash-720-novideo', {
                prompt: 'test',
                duration: 5,
                resolution: '720p',
                videos: ['https://example.test/ref.mp4'],
            }),
        ).toThrow('Reference count exceeds');
        expect(() => decode('sd-2.0-720-900', { prompt: 'test', duration: 15, resolution: '720p' })).toThrow(
            'requires at least one image',
        );
        expect(() =>
            decode('sd-2.0-720-900', {
                prompt: 'test',
                duration: 4,
                resolution: '720p',
                images: ['https://example.test/ref.png'],
            }),
        ).toThrow('duration must be 15 to 15 seconds');
    });

    it('uses the upstream-reported 720p capability for sd-2-vip-4k-novideo pending verification', () => {
        const model = 'sd-2-vip-4k-novideo';
        expect(decode(model, { prompt: 'test', duration: 5, resolution: '720p' }).requestBody).toMatchObject({
            model,
            resolution: '720p',
        });
        expect(() => decode(model, { prompt: 'test', duration: 5, resolution: '4k' })).toThrow(
            'resolution must be 720p',
        );
    });
});
