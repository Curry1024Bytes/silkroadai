import { describe, expect, it } from 'vitest';
import {
    buildGlobalModelRetirementPlan,
    GlobalModelRetirementPlanError,
    type RetirementCatalogModel,
    type RetirementChannel,
} from '../global-model-retirement-plan';

const target: RetirementCatalogModel = {
    id: 'model-1',
    slug: 'portal-model',
    display_name: 'Portal Model',
    enabled: true,
    archived: false,
    updated_at: '2026-12-19T00:00:00.000Z',
    upstream_map: { fast: { channel_id: 10, upstream_model: 'vendor-model' } },
    pending_upstream_map: { official: { channel_id: 20, upstream_model: 'vendor-model-next' } },
};

const other: RetirementCatalogModel = {
    ...target,
    id: 'model-2',
    slug: 'unrelated-model',
    display_name: 'Unrelated Model',
    upstream_map: {},
    pending_upstream_map: {},
};

function channel(id: number, overrides: Partial<RetirementChannel> = {}): RetirementChannel {
    return { id, name: `channel-${id}`, status: 1, models: '', model_mapping: '{}', ...overrides };
}

describe('buildGlobalModelRetirementPlan', () => {
    it('removes the Portal slug, all configured upstream names, and aliases chained to them', () => {
        const plan = buildGlobalModelRetirementPlan({
            target,
            catalog: [target, other],
            channels: [
                channel(10, {
                    models: 'portal-model,vendor-model,bridge,other-model',
                    model_mapping: JSON.stringify({
                        'portal-model': 'bridge',
                        bridge: 'vendor-model',
                        'other-model': 'other-provider',
                    }),
                }),
                channel(20, {
                    models: ['vendor-model-next', 'keep-me'],
                    model_mapping: { alias: 'vendor-model-next', 'keep-me': 'provider-keep' },
                }),
                channel(30, { models: 'unrelated', model_mapping: '{}' }),
            ],
        });

        expect(plan.target_names).toEqual(['portal-model', 'vendor-model', 'vendor-model-next']);
        expect(plan.blockers).toEqual([]);
        expect(plan.channels).toEqual([
            expect.objectContaining({
                id: 10,
                removed_models: ['bridge', 'portal-model', 'vendor-model'],
                removed_mapping_keys: ['bridge', 'portal-model'],
                after_models: ['other-model'],
                after_mapping: { 'other-model': 'other-provider' },
            }),
            expect.objectContaining({
                id: 20,
                removed_models: ['vendor-model-next'],
                removed_mapping_keys: ['alias'],
                after_models: ['keep-me'],
                after_mapping: { 'keep-me': 'provider-keep' },
            }),
        ]);
    });

    it('does not follow a removed alias forward into unrelated provider routes', () => {
        const retiring = {
            ...target,
            slug: 'target-model',
            upstream_map: { fast: { channel_id: 10, upstream_model: 'provider-model' } },
            pending_upstream_map: {},
        };
        const plan = buildGlobalModelRetirementPlan({
            target: retiring,
            catalog: [retiring, other],
            channels: [
                channel(10, {
                    models: 'target-model,provider-model,middle,other-provider,keep',
                    model_mapping: {
                        'target-model': 'middle',
                        middle: 'provider-model',
                        'other-provider': 'shared-provider',
                        keep: 'other-provider',
                    },
                }),
            ],
        });

        expect(plan.channels[0]).toMatchObject({
            removed_models: ['middle', 'provider-model', 'target-model'],
            removed_mapping_keys: ['middle', 'target-model'],
            after_models: ['other-provider', 'keep'],
            after_mapping: { 'other-provider': 'shared-provider', keep: 'other-provider' },
        });
    });

    it('preserves special mapping keys without prototype mutation', () => {
        const modelMapping = JSON.parse('{"__proto__":"vendor-model","keep":"vendor-keep"}') as Record<string, string>;
        const plan = buildGlobalModelRetirementPlan({
            target,
            catalog: [target, other],
            channels: [channel(10, { models: 'vendor-model,keep', model_mapping: modelMapping })],
        });

        expect(plan.channels[0].removed_mapping_keys).toEqual(['__proto__']);
        expect(plan.channels[0].after_mapping).toEqual({ keep: 'vendor-keep' });
    });

    it('blocks removal when another Portal model uses the same channel route', () => {
        const shared = {
            ...other,
            upstream_map: { fast: { channel_id: 10, upstream_model: 'vendor-model' } },
        };
        const plan = buildGlobalModelRetirementPlan({
            target,
            catalog: [target, shared],
            channels: [channel(10, { models: 'vendor-model', model_mapping: '{}' })],
        });
        expect(plan.blockers).toEqual([
            {
                channel_id: 10,
                channel_name: 'channel-10',
                model_slug: 'unrelated-model',
                model_name: 'Unrelated Model',
                shared_identifiers: ['vendor-model'],
            },
        ]);
    });

    it('blocks malformed source configuration instead of producing a partial plan', () => {
        expect(() =>
            buildGlobalModelRetirementPlan({
                target: { ...target, pending_upstream_map: { bad: null } },
                catalog: [target],
                channels: [channel(10)],
            }),
        ).toThrow(GlobalModelRetirementPlanError);
        expect(() =>
            buildGlobalModelRetirementPlan({
                target,
                catalog: [target],
                channels: [channel(10, { models: undefined })],
            }),
        ).toThrow(GlobalModelRetirementPlanError);
    });
});
