import { describe, expect, it } from 'vitest';

import type { PricingModel } from '../../../vendor/newapi-web/features/pricing/types';
import type { TypeName } from '@/lib/models/categorize';
import { filterByPlazaModelType, plazaModelTypeCounts } from '../../../vendor/newapi-web/features/pricing/lib/filters';

function model(model_name: string, type: TypeName): PricingModel {
    return {
        id: model_name.length,
        model_name,
        enable_groups: [],
        portal: {
            type,
            tiers: [],
            pricesByTier: {},
        },
    };
}

describe('model plaza type filters', () => {
    const models = [
        model('chat-model', 'chat'),
        model('vision-model', 'vision'),
        model('image-model', 'image-gen'),
        model('video-model', 'video'),
        model('audio-model', 'audio'),
        model('embedding-model', 'embedding'),
    ];

    it('groups chat and vision models under text', () => {
        expect(filterByPlazaModelType(models, 'text').map((item) => item.model_name)).toEqual([
            'chat-model',
            'vision-model',
        ]);
    });

    it('maps image to image generation and keeps other types distinct', () => {
        expect(filterByPlazaModelType(models, 'image').map((item) => item.model_name)).toEqual(['image-model']);
        expect(filterByPlazaModelType(models, 'video').map((item) => item.model_name)).toEqual(['video-model']);
    });

    it('counts each type once and omits unavailable types', () => {
        const counts = plazaModelTypeCounts(models);
        expect(counts.get('text')).toBe(2);
        expect(counts.get('image')).toBe(1);
        expect(counts.get('embedding')).toBe(1);
        expect(counts.size).toBe(5);
    });

    it('returns no models for an unsupported filter value', () => {
        expect(filterByPlazaModelType(models, 'unknown')).toEqual([]);
    });
});
