import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    applyModelPublish,
    buildModelPublishPlan,
    previewModelPublish,
    type ModelPublishChannel,
    type ModelPublishGroup,
    type ModelPublishModel,
} from '../model-publish';

const mocks = vi.hoisted(() => {
    const db = {
        channelGroup: { findMany: vi.fn() },
        catalogModel: { findMany: vi.fn() },
        adminAuditLog: { create: vi.fn() },
        $queryRaw: vi.fn(),
    };
    return { db, transaction: vi.fn(), getChannel: vi.fn(), updateChannel: vi.fn() };
});

vi.mock('@/lib/db', () => ({ prisma: { ...mocks.db, $transaction: mocks.transaction } }));
vi.mock('@/lib/newapi/client', () => ({
    getChannelStrict: mocks.getChannel,
    updateChannelStrict: mocks.updateChannel,
    NewApiError: class extends Error {},
}));

const groups: ModelPublishGroup[] = [
    { key: 'cheap', enabled: true, newapi_channel_ids: [10], newapi_group: 'cheap-group', is_default: true },
    { key: 'official', enabled: true, newapi_channel_ids: [20], newapi_group: 'official-group', is_default: false },
];

function channel(id: number, overrides: Partial<ModelPublishChannel> = {}): ModelPublishChannel {
    return {
        id,
        name: `channel-${id}`,
        status: 1,
        group: id === 20 ? 'official-group' : 'cheap-group',
        models: 'legacy-model,vendor-gpt',
        model_mapping: '{}',
        ...overrides,
    };
}

function model(overrides: Partial<ModelPublishModel> = {}): ModelPublishModel {
    return {
        slug: 'portal-gpt',
        enabled: true,
        upstream_map: { cheap: { channel_id: 10, upstream_model: 'vendor-gpt' } },
        ...overrides,
    };
}

describe('buildModelPublishPlan', () => {
    it('evaluates support individually for each channel registered to an enabled tier', () => {
        const plan = buildModelPublishPlan({
            models: [model()],
            groups: [{ ...groups[0], newapi_channel_ids: [10, 11] }],
            channels: [channel(10), channel(11, { models: 'legacy-model' })],
        });
        expect(plan.blocked).toBe(false);
        expect(plan.channels.map(({ id, changes }) => [id, changes[0].status])).toEqual([
            [10, 'eligible'],
            [11, 'blocked'],
        ]);
        expect(plan.channels[1].changes[0].reason).toBe('unverified_upstream');
    });

    it('distinguishes same-name mappings on existing routes from genuine additions', () => {
        const plan = buildModelPublishPlan({
            models: [
                model(),
                model({
                    slug: 'vendor-gpt',
                    upstream_map: { cheap: { channel_id: 10, upstream_model: 'vendor-gpt' } },
                }),
            ],
            groups,
            channels: [channel(10, { models: ['legacy-model', 'vendor-gpt'], model_mapping: null })],
        });
        expect(plan.channels[0].changes).toEqual([
            { slug: 'portal-gpt', status: 'eligible', reason: 'new_model', from: null, to: 'vendor-gpt' },
            { slug: 'vendor-gpt', status: 'unnecessary', reason: 'same_name', from: 'vendor-gpt', to: 'vendor-gpt' },
        ]);
    });

    it('leaves an identical existing explicit mapping alone', () => {
        const plan = buildModelPublishPlan({
            models: [model()],
            groups,
            channels: [channel(10, { models: 'portal-gpt', model_mapping: { 'portal-gpt': 'vendor-gpt' } })],
        });
        expect(plan.channels[0].changes[0]).toMatchObject({ status: 'unnecessary', reason: 'same_mapping' });
    });

    it('keeps the provider mapping for a catalog model already registered under the same name', () => {
        const slug = 'doubao-seedance-2-0-260128';
        const upstream = 'artsdance-2-0-pro-260801';
        const plan = buildModelPublishPlan({
            models: [model({ slug, upstream_map: { cheap: { channel_id: 10, upstream_model: slug } } })],
            groups,
            channels: [channel(10, { models: slug, model_mapping: { [slug]: upstream } })],
        });
        expect(plan.blocked).toBe(false);
        expect(plan.channels[0].changes[0]).toEqual({
            slug,
            status: 'unnecessary',
            reason: 'existing_channel_mapping',
            from: upstream,
            to: upstream,
        });
    });

    it.each([
        { models: 'portal-gpt', model_mapping: { 'portal-gpt': 'artsdance-model', 'artsdance-model': 'portal-gpt' } },
        { models: '', model_mapping: { 'portal-gpt': 'artsdance-model' } },
    ])('blocks an invalid or unlisted mapping for a same-name catalog entry (%j)', (overrides) => {
        const plan = buildModelPublishPlan({
            models: [model({ upstream_map: { cheap: { channel_id: 10, upstream_model: 'portal-gpt' } } })],
            groups,
            channels: [channel(10, overrides)],
        });
        expect(plan.channels[0].changes[0]).toMatchObject({ status: 'blocked', reason: 'mapping_conflict' });
    });

    it('blocks replacing an existing provider mapping with a different explicit target', () => {
        const plan = buildModelPublishPlan({
            models: [model()],
            groups,
            channels: [
                channel(10, { models: 'portal-gpt,vendor-gpt', model_mapping: { 'portal-gpt': 'artsdance-model' } }),
            ],
        });
        expect(plan.channels[0].changes[0]).toMatchObject({
            status: 'blocked',
            reason: 'mapping_conflict',
            from: 'artsdance-model',
            to: 'vendor-gpt',
        });
    });

    it.each([
        { models: 'portal-gpt,vendor-gpt', model_mapping: {} },
        { models: 'existing,vendor-gpt', model_mapping: { existing: 'portal-gpt' } },
        { models: 'portal-gpt-high,vendor-gpt', model_mapping: {} },
    ])('blocks new mappings that may reroute existing calls (%j)', (overrides) => {
        const plan = buildModelPublishPlan({ models: [model()], groups, channels: [channel(10, overrides)] });
        expect(plan.channels[0].changes[0]).toMatchObject({ status: 'blocked', reason: 'would_replace_direct_route' });
    });

    it.each([
        { models: 'vendor-gpt', model_mapping: { 'vendor-gpt': 'other' } },
        { models: 'vendor-gpt', model_mapping: { 'vendor-gpt': 'other', other: 'vendor-gpt' } },
        { models: 'vendor-gpt', model_mapping: { vendor: 'different-upstream' } },
        { status: 2 },
    ])('blocks a target without evidence on an enabled channel (%j)', (overrides) => {
        const plan = buildModelPublishPlan({ models: [model()], groups, channels: [channel(10, overrides)] });
        expect(plan.channels[0].changes[0]).toMatchObject({ status: 'blocked', reason: 'unverified_upstream' });
    });

    it('blocks a new reasoning alias that would take priority over a live base route', () => {
        const plan = buildModelPublishPlan({
            models: [model({ slug: 'gpt-5.4-high' })],
            groups,
            channels: [channel(10, { models: 'vendor-gpt' }), channel(20, { models: 'gpt-5.4' })],
        });
        expect(plan.channels[0].changes[0]).toMatchObject({ status: 'blocked', reason: 'would_replace_direct_route' });
    });

    it('blocks publishing into additional groups attached to a shared channel', () => {
        const plan = buildModelPublishPlan({
            models: [model()],
            groups,
            channels: [channel(10, { group: 'cheap-group,other-group' })],
        });
        expect(plan.channels[0].changes[0]).toMatchObject({ status: 'blocked', reason: 'channel_group_mismatch' });
    });

    it('recognizes a configured upstream by the end of an existing mapping chain', () => {
        const plan = buildModelPublishPlan({
            models: [model()],
            groups,
            channels: [
                channel(10, {
                    models: 'legacy-model',
                    model_mapping: { 'legacy-model': 'middle', middle: 'vendor-gpt' },
                }),
            ],
        });
        expect(plan.channels[0].changes[0]).toMatchObject({ status: 'eligible', reason: 'new_model' });
    });

    it('leaves disabled Portal models and unrelated channel routes out of the plan', () => {
        const plan = buildModelPublishPlan({
            models: [model({ enabled: false })],
            groups,
            channels: [channel(10), channel(20)],
        });
        expect(plan).toEqual({ blocked: false, issues: [], channels: [] });
    });

    it('blocks invalid topology and missing channels before any write', () => {
        const plan = buildModelPublishPlan({
            models: [model({ upstream_map: { missing: { channel_id: 999, upstream_model: 'x' } } })],
            groups,
            channels: [channel(10)],
        });
        expect(plan.blocked).toBe(true);
        expect(plan.issues).toEqual([{ code: 'unknown_tier', tier: 'missing', model: 'portal-gpt' }]);
    });

    it('blocks malformed channel fields instead of silently clearing them', () => {
        const plan = buildModelPublishPlan({
            models: [model()],
            groups,
            channels: [channel(10, { models: undefined, model_mapping: JSON.stringify({ bad: 1 }) })],
        });
        expect(plan.blocked).toBe(true);
        expect(plan.issues).toEqual([
            { code: 'invalid_channel_models', channel_id: 10 },
            { code: 'invalid_channel_mapping', channel_id: 10 },
        ]);
        expect(plan.channels).toEqual([]);
    });

    it('blocks malformed upstream map entries before channel planning', () => {
        const plan = buildModelPublishPlan({
            models: [model({ upstream_map: { cheap: null } })],
            groups,
            channels: [channel(10)],
        });
        expect(plan.blocked).toBe(true);
        expect(plan.issues).toContainEqual({ code: 'invalid_upstream_map', model: 'portal-gpt', tier: 'cheap' });
    });

    it('blocks publication when there are no active tiers so stale aliases cannot be cleared', () => {
        const plan = buildModelPublishPlan({
            models: [model({ enabled: false })],
            groups: [],
            channels: [
                channel(10, {
                    models: 'legacy-model,portal-gpt',
                    model_mapping: JSON.stringify({ 'portal-gpt': 'vendor-gpt' }),
                }),
            ],
        });
        expect(plan.blocked).toBe(true);
        expect(plan.issues).toContainEqual({ code: 'no_active_groups' });
        expect(plan.channels).toEqual([]);
    });
});

describe('applyModelPublish', () => {
    const eligible = { channel_id: 10, slug: 'portal-gpt' };
    let channels: Map<number, ModelPublishChannel>;

    beforeEach(() => {
        vi.resetAllMocks();
        process.env.PORTAL_JWT_SECRET ??= 'model-publish-test-secret';
        channels = new Map([
            [
                10,
                channel(10, {
                    key: 'secret-value',
                    models: 'legacy-model, vendor-gpt-shadow,vendor-gpt,conflicting',
                    model_mapping: JSON.stringify({
                        'legacy-model': 'another-vendor',
                        conflicting: 'current-upstream',
                    }),
                }),
            ],
            [20, channel(20)],
        ]);
        mocks.db.channelGroup.findMany.mockResolvedValue(groups);
        mocks.db.catalogModel.findMany.mockResolvedValue([
            model(),
            model({ slug: 'not-selected' }),
            model({ slug: 'conflicting', upstream_map: { cheap: { channel_id: 10, upstream_model: 'conflicting' } } }),
            model({ slug: 'vendor-gpt', upstream_map: { cheap: { channel_id: 10, upstream_model: 'vendor-gpt' } } }),
            model({
                slug: 'other-channel',
                upstream_map: { official: { channel_id: 20, upstream_model: 'vendor-gpt' } },
            }),
        ]);
        mocks.db.$queryRaw.mockResolvedValue([{ locked: true }]);
        mocks.transaction.mockImplementation((callback) => callback(mocks.db));
        mocks.getChannel.mockImplementation(async (id: number) => structuredClone(channels.get(id)));
        mocks.updateChannel.mockImplementation(async (next: ModelPublishChannel) => channels.set(next.id, next));
    });

    it('previews without writing or returning full channel details', async () => {
        const preview = await previewModelPublish('tenant');
        expect(preview.channels).toHaveLength(2);
        expect(JSON.stringify(preview)).not.toContain('secret-value');
        expect(mocks.updateChannel).not.toHaveBeenCalled();
    });

    it('writes only selected channel/model pairs and preserves existing routes', async () => {
        const preview = await previewModelPublish('tenant');
        channels.get(10)!.used_quota = 42;
        expect(await applyModelPublish('tenant', 'admin', preview.preview_token, [eligible])).toEqual({
            applied: { channels: 1, models: 1 },
        });
        expect(mocks.updateChannel).toHaveBeenCalledTimes(1);
        expect(channels.get(10)).toMatchObject({
            models: 'legacy-model, vendor-gpt-shadow,vendor-gpt,conflicting,portal-gpt',
            model_mapping: JSON.stringify({
                'legacy-model': 'another-vendor',
                conflicting: 'current-upstream',
                'portal-gpt': 'vendor-gpt',
            }),
        });
        expect(channels.get(20)?.models).toBe('legacy-model,vendor-gpt');
        expect(mocks.db.adminAuditLog.create).toHaveBeenCalledTimes(1);
        await expect(applyModelPublish('tenant', 'admin', preview.preview_token, [eligible])).rejects.toMatchObject({
            code: 'preview_stale',
        });
        expect(mocks.updateChannel).toHaveBeenCalledTimes(1);
    });

    it.each(['conflicting', 'vendor-gpt', 'unlisted'])(
        'rejects ineligible selections before writing (%s)',
        async (slug) => {
            const preview = await previewModelPublish('tenant');
            await expect(
                applyModelPublish('tenant', 'admin', preview.preview_token, [eligible, { channel_id: 10, slug }]),
            ).rejects.toMatchObject({ code: 'selection_blocked' });
            expect(mocks.updateChannel).not.toHaveBeenCalled();
        },
    );

    it('rejects duplicates and a concurrent publication before writing', async () => {
        const preview = await previewModelPublish('tenant');
        await expect(
            applyModelPublish('tenant', 'admin', preview.preview_token, [eligible, eligible]),
        ).rejects.toMatchObject({ code: 'invalid_input' });
        mocks.db.$queryRaw.mockResolvedValueOnce([{ locked: false }]);
        await expect(applyModelPublish('tenant', 'admin', preview.preview_token, [eligible])).rejects.toMatchObject({
            code: 'publish_busy',
        });
        expect(mocks.updateChannel).not.toHaveBeenCalled();
    });

    it('reports an unverified result when new-api saves the row but rejects the update', async () => {
        const preview = await previewModelPublish('tenant');
        mocks.updateChannel.mockImplementationOnce(async (next: ModelPublishChannel) => {
            channels.set(next.id, next);
            throw new Error('ability update failed');
        });

        await expect(applyModelPublish('tenant', 'admin', preview.preview_token, [eligible])).rejects.toMatchObject({
            code: 'publish_unverified',
            message: expect.stringContaining('配置已写入，但 new-api 未确认路由更新'),
        });
        expect(mocks.db.adminAuditLog.create).not.toHaveBeenCalled();
    });

    it('stops a write if upstream configuration changes after reading the signed snapshot', async () => {
        const preview = await previewModelPublish('tenant');
        mocks.getChannel.mockResolvedValueOnce(structuredClone(channels.get(10)));
        channels.get(10)!.model_mapping = JSON.stringify({ 'portal-gpt': 'changed-upstream' });
        await expect(applyModelPublish('tenant', 'admin', preview.preview_token, [eligible])).rejects.toMatchObject({
            code: 'preview_stale',
        });
        expect(mocks.updateChannel).not.toHaveBeenCalled();
    });
});
