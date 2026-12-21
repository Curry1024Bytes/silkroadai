import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TierPricing } from '@/lib/models/machine-catalog';
import {
    exposeSdSpecialTaskModel,
    getActiveSdSpecialModels,
    isActiveSdSpecialSku,
    isSdSpecialLegacyModel,
    isSdSpecialPublicModel,
    resolveSdSpecialVideoRequest,
    sdSpecialPrices,
    sdSpecialPublicModelForSku,
    sdSpecialSpecs,
    sdSpecialTaskModelForSku,
    sdSpecialZone,
} from '../sd-special-video';

const flag = 'PORTAL_SD_EXPANDED_MODELS_ENABLED';
const noVideoFlag = 'PORTAL_SD_25_1080P_NOVIDEO_ENABLED';
const officialAndSpecialFlag = 'PORTAL_SD_OFFICIAL_AND_SPECIAL_ENABLED';
const referenceVideo = [{ type: 'video', role: 'reference', url: 'https://example.com/reference.mp4' }];

function secondsPrice(price: number): TierPricing {
    return {
        input_cny_per_1m: null,
        output_cny_per_1m: null,
        per_image_cny: null,
        billing_details: {
            version: 1,
            mode: 'media',
            unit: 'cny_per_second',
            default_price: price,
            resolution_prices: {},
        },
    };
}

afterEach(() => vi.unstubAllEnvs());

describe('SD特惠 model registry', () => {
    it('preserves the five original models and the shared 1080p route with the flag off', () => {
        vi.stubEnv(flag, undefined);
        vi.stubEnv(noVideoFlag, undefined);
        vi.stubEnv(officialAndSpecialFlag, undefined);
        expect(getActiveSdSpecialModels()).toEqual(['sd-2-mini', 'sd-2-fast', 'sd-2-vip', 'sd-2.5', 'sd-2.5-flash']);
        expect(resolveSdSpecialVideoRequest({ resolution: '1080p', duration: 8 }, 'sd-2.5')).toMatchObject({
            body: { model: 'sd-2.5-1080P' },
        });
        expect(resolveSdSpecialVideoRequest({ resolution: '4k', duration: 8 }, 'sd-2.5')).toHaveProperty('error');
        expect(resolveSdSpecialVideoRequest({ resolution: '480p', duration: 8 }, 'sd-2.5-官方版')).toHaveProperty(
            'error',
        );
        expect(sdSpecialPublicModelForSku('sd-2.5-官方版-480p')).toBe('sd-2.5-官方版');
        expect(sdSpecialPrices('sd-2.5', (sku) => (sku === 'sd-2.5-1080P' ? secondsPrice(1.2) : null))).toMatchObject({
            billing_details: { resolution_prices: { '1080p': 1.2 }, reference_video_prices: { '1080p': 1.2 } },
        });
    });

    it('activates only the no-reference 1080p SKU and feeds both prices to the public catalog', () => {
        vi.stubEnv(flag, 'false');
        vi.stubEnv(noVideoFlag, 'false');
        const modelsBefore = getActiveSdSpecialModels();
        const specsBefore = modelsBefore.flatMap((model) =>
            sdSpecialSpecs(model).flatMap(([, spec]) => [spec.withoutVideo[0], spec.withVideo?.[0]]),
        );

        vi.stubEnv(noVideoFlag, 'true');
        expect(getActiveSdSpecialModels()).toEqual(modelsBefore);
        const newSkus = getActiveSdSpecialModels()
            .flatMap((model) =>
                sdSpecialSpecs(model).flatMap(([, spec]) => [spec.withoutVideo[0], spec.withVideo?.[0]]),
            )
            .filter((sku) => !specsBefore.includes(sku));
        expect(newSkus).toEqual(['sd-2.5-1080P-novideo']);
        expect(isActiveSdSpecialSku('sd-2.5-1080P-novideo')).toBe(true);
        expect(isActiveSdSpecialSku('sd-2.5-1080P')).toBe(true);

        const prices: Record<string, number> = { 'sd-2.5-1080P': 1.2, 'sd-2.5-1080P-novideo': 0.96, 'sd-2.5-4k': 3.2 };
        expect(sdSpecialPrices('sd-2.5', (sku) => (prices[sku] ? secondsPrice(prices[sku]) : null))).toMatchObject({
            billing_details: { resolution_prices: { '1080p': 0.96 }, reference_video_prices: { '1080p': 1.2 } },
        });
    });

    it('resolves all 43 request combinations to 33 exact SKUs across the three categories', () => {
        vi.stubEnv(flag, 'true');
        const models = getActiveSdSpecialModels();
        expect(models.filter((id) => sdSpecialZone(id) === 'activity')).toHaveLength(5);
        expect(models.filter((id) => sdSpecialZone(id) === 'official')).toHaveLength(4);
        expect(models.filter((id) => sdSpecialZone(id) === 'special')).toHaveLength(1);
        const allSkus = new Set<string>();
        let combinations = 0;
        for (const model of models) {
            for (const [resolution, spec] of sdSpecialSpecs(model)) {
                for (const withVideo of [false, true]) {
                    const variant = withVideo ? spec.withVideo : spec.withoutVideo;
                    if (!variant) continue;
                    const [sku, min, max] = variant;
                    for (const duration of new Set([min, max])) {
                        const body = { resolution, duration, ...(withVideo ? { references: referenceVideo } : {}) };
                        expect(resolveSdSpecialVideoRequest(body, model)).toEqual({ body: { ...body, model: sku } });
                    }
                    combinations++;
                    allSkus.add(sku);
                    expect(isSdSpecialLegacyModel(sku)).toBe(true);
                    expect(sdSpecialPublicModelForSku(sku)).toBe(model);
                }
            }
        }
        expect(combinations).toBe(43);
        expect(allSkus.size).toBe(33);
    });

    it('releases the ten official and limited-time SKUs while keeping unavailable activity specs hidden', () => {
        vi.stubEnv(flag, 'false');
        vi.stubEnv(noVideoFlag, 'true');
        vi.stubEnv(officialAndSpecialFlag, 'false');
        const activityModels = getActiveSdSpecialModels();
        const officialAndSpecialSkus = {
            'sd-2.0-mini-官方版': ['sd-2.0-mini-官方版-480p', 'sd-2.0-mini-官方版-720p'],
            'sd-2.0-fast-官方版': ['sd-2.0-fast-官方版-480p', 'sd-2.0-fast-官方版-720p'],
            'sd-2.0-官方版': ['sd-2.0-官方版-480p', 'sd-2.0-官方版-720p'],
            'sd-2.5-官方版': ['sd-2.5-官方版-480p', 'sd-2.5-官方版-720p'],
            'sd-2.5-限时特价': ['sd-2.5-480P-限时特价', 'sd-2.5-720P-限时特价'],
        } as const;

        vi.stubEnv(officialAndSpecialFlag, 'true');
        expect(getActiveSdSpecialModels()).toEqual([...activityModels, ...Object.keys(officialAndSpecialSkus)]);
        for (const model of getActiveSdSpecialModels().filter((id) => !activityModels.includes(id))) {
            expect(sdSpecialSpecs(model).map(([resolution]) => resolution)).toEqual(['480p', '720p']);
        }
        for (const [resolution, index] of [
            ['480p', 0],
            ['720p', 1],
        ] as const) {
            for (const model of Object.keys(officialAndSpecialSkus) as (keyof typeof officialAndSpecialSkus)[]) {
                const sku = officialAndSpecialSkus[model][index];
                expect(isActiveSdSpecialSku(sku)).toBe(true);
                expect(resolveSdSpecialVideoRequest({ resolution, duration: 5 }, model)).toMatchObject({
                    body: { model: sku },
                });
                expect(
                    resolveSdSpecialVideoRequest({ resolution, duration: 5, references: referenceVideo }, model),
                ).toMatchObject({ body: { model: sku } });
            }
        }
        expect(isActiveSdSpecialSku('sd-2.5-1080P-novideo')).toBe(true);
        for (const sku of ['sd-2-vip-1080', 'sd-2-vip-4k', 'sd-2.5-4k']) {
            expect(isActiveSdSpecialSku(sku)).toBe(false);
        }
    });

    it('separates 1080p requests, accepts 4K without video and excludes unsupported video prices', () => {
        vi.stubEnv(flag, 'true');
        expect(resolveSdSpecialVideoRequest({ resolution: '1080P', duration: 4 }, 'sd-2.5')).toEqual({
            body: { resolution: '1080p', duration: 4, model: 'sd-2.5-1080P-novideo' },
        });
        expect(
            resolveSdSpecialVideoRequest({ resolution: '1080p', duration: 4, references: referenceVideo }, 'sd-2.5'),
        ).toMatchObject({ body: { model: 'sd-2.5-1080P' } });
        expect(resolveSdSpecialVideoRequest({ resolution: '4K', duration: 4 }, 'sd-2.5')).toMatchObject({
            body: { resolution: '4k', model: 'sd-2.5-4k' },
        });
        expect(
            resolveSdSpecialVideoRequest({ resolution: '4k', duration: 4, references: referenceVideo }, 'sd-2.5'),
        ).toEqual({ error: 'sd-2.5 at 4k does not support reference video' });
        expect(
            resolveSdSpecialVideoRequest({ resolution: '1080p', duration: 4, references: referenceVideo }, 'sd-2-vip'),
        ).toHaveProperty('error');
        expect(resolveSdSpecialVideoRequest({ resolution: '720p', duration: 4 }, 'sd-2.0-fast-官方版')).toHaveProperty(
            'error',
        );
        const prices: Record<string, number> = { 'sd-2.5-1080P': 1.2, 'sd-2.5-1080P-novideo': 1, 'sd-2.5-4k': 3 };
        expect(sdSpecialPrices('sd-2.5', (sku) => (prices[sku] ? secondsPrice(prices[sku]) : null))).toMatchObject({
            billing_details: {
                resolution_prices: { '1080p': 1, '4k': 3 },
                reference_video_prices: { '1080p': 1.2 },
            },
        });
    });

    it('keeps exact casing for task rewrites and preserves expanded task names after a rollback', () => {
        vi.stubEnv(flag, undefined);
        expect(sdSpecialPublicModelForSku('sd-2.5-flash-720P')).toBeUndefined();
        expect(resolveSdSpecialVideoRequest({ resolution: '720p', duration: 5 }, 'sd-2.5-flash')).toHaveProperty(
            'error',
        );
        const task = { model: 'sd-2.5-flash-480P', data: { model: 'sd-2.5-480P-限时特价' } };
        expect(exposeSdSpecialTaskModel(task)).toBe(true);
        expect(task).toEqual({ model: 'sd-2.5-flash', data: { model: 'sd-2.5-限时特价' } });
    });

    it('reads retired Flash task models without making 720p available for pricing or submission', () => {
        vi.stubEnv(flag, 'true');
        const task = { model: 'sd-2.5-flash-720P', data: { model: 'sd-2.5-flash-720-novideo' } };
        for (const sku of [task.model, task.data.model]) {
            expect(sdSpecialPublicModelForSku(sku)).toBeUndefined();
            expect(isActiveSdSpecialSku(sku)).toBe(false);
            expect(sdSpecialTaskModelForSku(sku)).toBe('sd-2.5-flash');
        }
        expect(exposeSdSpecialTaskModel(task)).toBe(true);
        expect(task).toEqual({ model: 'sd-2.5-flash', data: { model: 'sd-2.5-flash' } });
        for (const model of ['sd-2.5-flash-720p', 'sd-2.5-flash-720anci']) {
            expect(exposeSdSpecialTaskModel({ model })).toBe(false);
        }
        for (const references of [undefined, referenceVideo]) {
            expect(
                resolveSdSpecialVideoRequest({ resolution: '720p', duration: 5, references }, 'sd-2.5-flash'),
            ).toHaveProperty('error');
        }
    });

    it('recognizes all newly integrated AIGAS SKUs as internal-only until live testing', () => {
        const staged = [
            'sd-2-vip-1080-novideo',
            'sd-2-vip-4k-novideo',
            'sd-2.5-4K-novideo',
            'sd-2.5-官方版-1080p',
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
            'sd-2.0-720-900',
            'sd-2.0-720P-官转版',
            'sd-2.5-480-fixed',
            'sd-2.5-720-301010vip',
            'sd-2.5-flash-720anci',
            'sd-2.6-flash-720-fixed',
        ];

        expect(staged).toHaveLength(20);
        for (const sku of staged) {
            expect(isSdSpecialLegacyModel(sku)).toBe(true);
            expect(isSdSpecialPublicModel(sku)).toBe(false);
            expect(isActiveSdSpecialSku(sku)).toBe(false);
            expect(sdSpecialPublicModelForSku(sku)).toBeUndefined();
        }
    });

    it('normalizes legacy supplier fields before selecting a billable SKU', () => {
        vi.stubEnv(flag, 'true');
        const image = 'https://example.com/image.jpg';
        const video = 'https://example.com/video.mp4';
        const audio = 'https://example.com/audio.mp3';
        expect(
            resolveSdSpecialVideoRequest(
                {
                    prompt: 'x',
                    resolution: '720P',
                    seconds: '4',
                    ratio: '9:16',
                    orientation: 'portrait',
                    images: [image],
                    videos: [video],
                    audios: [audio],
                    watermark: false,
                },
                'sd-2.5',
            ),
        ).toEqual({
            body: {
                prompt: 'x',
                model: 'sd-2.5-720P',
                resolution: '720p',
                duration: 4,
                aspect_ratio: '9:16',
                references: [
                    { type: 'image', role: 'reference', url: image },
                    { type: 'video', role: 'reference', url: video },
                    { type: 'audio', role: 'reference', url: audio },
                ],
                watermark: false,
            },
        });
    });

    it.each([
        { seconds: '5' },
        { seconds: '4.5' },
        { ratio: '16:9', orientation: 'portrait' },
        { orientation: 'auto' },
        { references: referenceVideo, videos: [] },
        { videos: [32] },
        { size: '1280x720' },
    ])('rejects conflicting or unsupported supplier fields %j', (rest) => {
        expect(resolveSdSpecialVideoRequest({ duration: 4, resolution: '720p', ...rest }, 'sd-2.5')).toHaveProperty(
            'error',
        );
    });

    it('rejects legacy video references for a no-video SKU before making an upstream request', () => {
        vi.stubEnv(flag, 'true');
        expect(
            resolveSdSpecialVideoRequest(
                {
                    duration: 4,
                    resolution: '4k',
                    videos: ['https://example.com/video.mp4'],
                },
                'sd-2.5',
            ),
        ).toEqual({ error: 'sd-2.5 at 4k does not support reference video' });
    });
});
