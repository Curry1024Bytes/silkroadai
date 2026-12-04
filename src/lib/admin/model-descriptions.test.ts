import { describe, expect, it } from 'vitest';
import { readMarketplaceDescriptions, readPricingDescriptions, supplierModelName } from './model-descriptions';

describe('model description metadata', () => {
    it('preserves original pricing descriptions and requires a valid envelope', () => {
        expect(readPricingDescriptions({ success: false, data: [] })).toBeNull();
        expect(
            readPricingDescriptions({
                success: true,
                data: [
                    { model_name: 'sd-2.5-1080P', description: '  原文\n第二行  ' },
                    { model_name: 'empty', description: '' },
                    { model_name: 'missing-description' },
                ],
            }),
        ).toEqual(
            new Map([
                ['sd-2.5-1080P', '  原文\n第二行  '],
                ['empty', null],
            ]),
        );
    });

    it('uses the official marketplace description for each exact supplier model revision', () => {
        const descriptions = readMarketplaceDescriptions({
            models: [
                { model_id: 'artsdance-2-0-pro-260801', description: '' },
                { model_id: 'artsdance-2-0-pro-261101', description: '', model_description: '  上游原文  ' },
                { model_id: 'artsdance-2-0-mini-260801', description: '模型卡', model_description: '旧描述' },
            ],
        });
        expect(descriptions?.get('artsdance-2-0-pro-260801')).toBeNull();
        expect(descriptions?.get('artsdance-2-0-pro-261101')).toBe('  上游原文  ');
        expect(descriptions?.get('artsdance-2-0-mini-260801')).toBe('模型卡');
        expect(descriptions?.get('artsdance-2-0-mini-261101')).toBeUndefined();
    });

    it('resolves the registered model through the channel mapping and rejects invalid mappings', () => {
        const channel = {
            id: 13,
            models: 'doubao-seedance-2-0-260128,another-model',
            model_mapping: '{"doubao-seedance-2-0-260128":"artsdance-2-0-pro-261101"}',
        };
        expect(supplierModelName(channel, 'doubao-seedance-2-0-260128')).toBe('artsdance-2-0-pro-261101');
        expect(supplierModelName(channel, 'another-model')).toBe('another-model');
        expect(supplierModelName(channel, 'different-model')).toBeUndefined();
        expect(supplierModelName({ ...channel, model_mapping: '{' }, 'another-model')).toBeUndefined();
    });
});
