import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TierPricing } from '@/lib/models/machine-catalog';
import {
    exposeSdSpecialTaskModel,
    getActiveSdSpecialModels,
    isSdSpecialLegacyModel,
    resolveSdSpecialVideoRequest,
    sdSpecialPrices,
    sdSpecialPublicModelForSku,
    sdSpecialSpecs,
    sdSpecialZone,
} from '../sd-special-video';

const flag = 'PORTAL_SD_EXPANDED_MODELS_ENABLED';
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

    it('resolves all 45 request combinations to 35 exact SKUs across the three categories', () => {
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
        expect(combinations).toBe(45);
        expect(allSkus.size).toBe(35);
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
        expect(sdSpecialPublicModelForSku('sd-2.5-flash-720p')).toBeUndefined();
        const task = { model: 'sd-2.5-flash-720P', data: { model: 'sd-2.5-480P-限时特价' } };
        expect(exposeSdSpecialTaskModel(task)).toBe(true);
        expect(task).toEqual({ model: 'sd-2.5-flash', data: { model: 'sd-2.5-限时特价' } });
    });
});
