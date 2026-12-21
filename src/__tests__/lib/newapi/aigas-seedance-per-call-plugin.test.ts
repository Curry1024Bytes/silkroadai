import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { AIGAS_SEEDANCE_CALL_MODELS, AIGAS_SEEDANCE_CALL_PLUGIN_KEY } from '@/lib/aigas-seedance-call';
import { advancedSyncPrice, syncModelModality } from '@/lib/newapi/catalog-sync-advanced';
import { USD_TO_CNY_RATE } from '@/lib/newapi/quota-units';

const source = readFileSync('deploy/newapi/aigas-seedance-per-call.mjs', 'utf8');
const plugin = runInNewContext(
    source.replace(/^export /gm, '') +
        '\n({ meta, protocols, buildSubmitRequest, parseSubmitResponse, buildQueryRequest, parseTaskResult, extractUsage, extractUsageOnComplete, listArtifacts, buildContentRequest })',
);
const baseUrl = 'https://www.aigasapi.com';

function decode(model: string, value: Record<string, unknown>) {
    return plugin.protocols.openai_video.decodeRequest({ model, body: { kind: 'json', value } });
}

describe('dedicated Seedance per-request plugin', () => {
    it('declares exactly the six agreed SKUs and marks them as video', () => {
        expect(plugin.meta.key).toBe(AIGAS_SEEDANCE_CALL_PLUGIN_KEY);
        expect([...plugin.meta.models].sort()).toEqual([...AIGAS_SEEDANCE_CALL_MODELS].sort());
        expect(plugin.meta.fetchMode).toBe('per_task');
        expect(plugin.meta.usageSchema).toMatchObject({ calls: { type: 'number', unit: 'count' } });
        for (const model of AIGAS_SEEDANCE_CALL_MODELS) {
            const raw = {
                modelRatio: {},
                completionRatio: {},
                modelPrice: {},
                groupRatio: {},
                pluginBillingExpr: {
                    [`${AIGAS_SEEDANCE_CALL_PLUGIN_KEY}::${model}`]: 'tier("base", u("calls") * 2.5)',
                },
            };
            expect(syncModelModality(raw, model, 'chat')).toBe('video');
            expect(advancedSyncPrice(raw, model, 1, AIGAS_SEEDANCE_CALL_PLUGIN_KEY, 'SD特惠-按次')).toMatchObject({
                basis: 'request',
                price: {
                    billing_details: {
                        mode: 'media',
                        unit: 'cny_per_request',
                        default_price: 2.5 * USD_TO_CNY_RATE,
                    },
                },
            });
        }
        expect(
            advancedSyncPrice(
                {
                    modelRatio: {},
                    completionRatio: {},
                    modelPrice: {},
                    groupRatio: {},
                    pluginBillingExpr: {
                        [`${AIGAS_SEEDANCE_CALL_PLUGIN_KEY}::other-model`]: 'tier("base", u("calls") * 2.5)',
                    },
                },
                'other-model',
                1,
                AIGAS_SEEDANCE_CALL_PLUGIN_KEY,
                'SD特惠-按次',
            )?.price,
        ).toBeNull();
    });

    it.each([
        ['sd-2.0-720-900', false, false],
        ['sd-2.0-720P-官转版', true, true],
        ['sd-2.5-480-fixed', true, false],
        ['sd-2.5-720-301010vip', true, true],
        ['sd-2.5-flash-720anci', false, false],
        ['sd-2.6-flash-720-fixed', true, false],
    ] as const)('checks the exact aspect ratios and watermark for %s', (model, wide, watermark) => {
        const body = {
            prompt: 'test',
            duration: 15,
            images: ['https://example.test/image.png'],
            aspect_ratio: '9:16',
            watermark: false,
        };
        expect(decode(model, body).requestBody).toMatchObject(body);
        expect(() => decode(model, { ...body, aspect_ratio: '2:1' })).toThrow('aspect ratio');
        expect(() => decode(model, { ...body, watermark: 'true' })).toThrow('watermark');
        const withWatermark = () => decode(model, { ...body, watermark: true });
        if (watermark) expect(withWatermark().requestBody.watermark).toBe(true);
        else expect(withWatermark).toThrow('watermark');
        const ultrawide = () => decode(model, { ...body, aspect_ratio: '21:9' });
        if (wide) expect(ultrawide().requestBody.aspect_ratio).toBe('21:9');
        else expect(ultrawide).toThrow('aspect ratio');
        const square = () => decode(model, { ...body, aspect_ratio: '1:1' });
        if (model === 'sd-2.0-720-900') expect(square).toThrow('aspect ratio');
        else expect(square().requestBody.aspect_ratio).toBe('1:1');
    });

    it('validates the request, submits exactly one task and settles one call', () => {
        const model = 'sd-2.5-720-301010vip';
        const body = { prompt: 'make a short clip', duration: 5, resolution: '1080p' };
        expect(decode(model, body).requestBody).toEqual({ ...body, model });
        const request = plugin.buildSubmitRequest({
            model,
            baseUrl,
            apiKey: 'fixture-key',
            publicTaskId: 'task_1234567890abcdef1234567890abcdef',
            requestBody: { ...body, model },
        });
        expect(request).toMatchObject({
            url: `${baseUrl}/v1/videos`,
            method: 'POST',
            body: { ...body, model, out_task_id: 'llmroute-task_1234567890abcdef1234567890abcdef' },
        });
        expect(plugin.parseSubmitResponse({}, { body: { task_id: 'upstream-task' } })).toMatchObject({
            taskId: 'upstream-task',
        });
        expect(plugin.buildQueryRequest({ baseUrl, apiKey: 'fixture-key', taskId: 'upstream-task' })).toMatchObject({
            url: `${baseUrl}/v1/videos/upstream-task`,
            method: 'GET',
        });
        expect(plugin.extractUsage({})).toEqual({ calls: 1 });
        expect(plugin.extractUsageOnComplete({}, {}, { seconds: 30 })).toEqual({ calls: 1 });
        const completed = plugin.parseTaskResult(
            {},
            { status: 'completed', metadata: { url: 'https://cdn.test/video.mp4' } },
        );
        expect(completed).toMatchObject({ status: 'SUCCESS', state: { videoUrl: 'https://cdn.test/video.mp4' } });
        expect(plugin.listArtifacts({ status: 'SUCCESS', state: completed.state })).toEqual([
            { key: 'video', type: 'video' },
        ]);

        expect(
            plugin.buildContentRequest({
                baseUrl,
                state: completed.state,
                apiKey: 'secret',
                artifactKey: 'video',
                clientRequest: { method: 'GET' },
            }),
        ).toEqual({ url: 'https://cdn.test/video.mp4', method: 'GET', credentialless: true });
        for (const invalid of [
            { model: 'wrong' },
            { duration: [5] },
            { references: 'invalid' },
            { images: [''] },
            { images: ['x'], references: [] },
        ]) {
            expect(() => decode(model, { ...body, ...invalid })).toThrow();
        }
        expect(() => decode('constructor', body)).toThrow('Unsupported');
        expect(() => decode(model, { ...body, resolution: '4k' })).toThrow('resolution must be 720p or 1080p');
        expect(() => decode(model, { ...body, duration: 31 })).toThrow('duration must be 4 to 30 seconds');
        expect(() => decode('not-in-plugin', body)).toThrow('Unsupported AIGAS per-request Seedance model');
    });
});
