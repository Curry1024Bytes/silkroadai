import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PLATFORM_TENANT_ID } from '../tenant-scope';
import { applyGlobalModelRetirement, previewGlobalModelRetirement } from '../global-model-retirement';

const mocks = vi.hoisted(() => {
    const db = {
        catalogModel: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
        pricingPublishCoordinator: { upsert: vi.fn() },
        channelGroupRetirementJob: { findFirst: vi.fn() },
        $queryRaw: vi.fn(),
    };
    return {
        db,
        transaction: vi.fn(),
        listChannels: vi.fn(),
        getChannel: vi.fn(),
        updateChannel: vi.fn(),
    };
});

vi.mock('@/lib/db', () => ({ prisma: { ...mocks.db, $transaction: mocks.transaction } }));
vi.mock('@/lib/newapi/client', () => ({
    getChannelStrict: mocks.getChannel,
    listChannelsForCatalogSync: mocks.listChannels,
    updateChannelStrict: mocks.updateChannel,
}));

const model = {
    id: 'model-1',
    tenant_id: PLATFORM_TENANT_ID,
    slug: 'portal-model',
    display_name: 'Portal Model',
    enabled: true,
    archived: false,
    updated_at: new Date('2026-12-19T00:00:00.000Z'),
    upstream_map: { fast: { channel_id: 10, upstream_model: 'vendor-model' } },
    pending_upstream_map: {},
};

function channel(id: number, models: unknown = 'portal-model,vendor-model,keep') {
    return {
        id,
        name: `channel-${id}`,
        status: 1,
        key: `secret-${id}`,
        models,
        model_mapping: JSON.stringify({ 'portal-model': 'vendor-model', keep: 'vendor-keep' }) as unknown,
        model_ratio: { 'vendor-model': 1 },
    };
}

describe('global model retirement', () => {
    let liveChannels: Map<number, ReturnType<typeof channel>>;

    beforeEach(() => {
        vi.resetAllMocks();
        process.env.PORTAL_JWT_SECRET ??= 'global-retirement-test-secret';
        process.env.NEWAPI_LLMROUTE_PRICING_ENABLED = 'false';
        liveChannels = new Map([
            [10, channel(10)],
            [20, channel(20, ['portal-model', 'keep'])],
        ]);
        mocks.db.catalogModel.findFirst.mockResolvedValue(model);
        mocks.db.catalogModel.findMany.mockResolvedValue([model]);
        mocks.db.catalogModel.update.mockResolvedValue({ ...model, enabled: false, archived: true });
        mocks.db.pricingPublishCoordinator.upsert.mockResolvedValue({ active_job_id: null });
        mocks.db.channelGroupRetirementJob.findFirst.mockResolvedValue(null);
        mocks.db.$queryRaw.mockResolvedValue([{ locked: true }]);
        mocks.transaction.mockImplementation((callback) => callback(mocks.db));
        mocks.listChannels.mockImplementation(async () => [...liveChannels.values()]);
        mocks.getChannel.mockImplementation(async (id: number) => structuredClone(liveChannels.get(id)));
        mocks.updateChannel.mockImplementation(async (updated: ReturnType<typeof channel>) => {
            liveChannels.set(updated.id, updated);
        });
    });

    it('previews all affected channels without writing and does not expose channel secrets', async () => {
        const preview = await previewGlobalModelRetirement(model.id);

        expect(preview.channels.map(({ id }) => id)).toEqual([10, 20]);
        expect(preview.price_history).toBe('preserved');
        expect(JSON.stringify(preview)).not.toContain('secret-');
        expect(JSON.stringify(preview)).not.toContain('model_ratio');
        expect(mocks.updateChannel).not.toHaveBeenCalled();
        expect(mocks.db.catalogModel.update).not.toHaveBeenCalled();
    });

    it('removes channel routes, verifies the writes, and archives Portal while retaining price history', async () => {
        const preview = await previewGlobalModelRetirement(model.id);
        const result = await applyGlobalModelRetirement(model.id, preview.preview_token);

        expect(result).toMatchObject({
            success: true,
            model: { id: model.id, slug: model.slug },
            updated_channel_ids: [10, 20],
            removed_channels: 2,
            price_history: 'preserved',
        });
        expect(liveChannels.get(10)).toMatchObject({
            models: 'keep',
            model_mapping: JSON.stringify({ keep: 'vendor-keep' }),
            model_ratio: { 'vendor-model': 1 },
            key: 'secret-10',
        });
        expect(liveChannels.get(20)?.models).toBe('keep');
        expect(mocks.db.catalogModel.update).toHaveBeenCalledWith({
            where: { id: model.id, tenant_id: PLATFORM_TENANT_ID, updated_at: model.updated_at },
            data: {
                enabled: false,
                archived: true,
                upstream_map: {},
                pending_upstream_map: {},
            },
        });
    });

    it('writes null model mappings back as the new-api string format', async () => {
        liveChannels = new Map([[10, { ...channel(10), model_mapping: null }]]);
        mocks.listChannels.mockImplementation(async () => [...liveChannels.values()]);
        mocks.getChannel.mockImplementation(async (id: number) => structuredClone(liveChannels.get(id)));
        mocks.updateChannel.mockImplementation(async (updated: ReturnType<typeof channel>) => {
            liveChannels.set(updated.id, updated);
        });

        const preview = await previewGlobalModelRetirement(model.id);
        await applyGlobalModelRetirement(model.id, preview.preview_token);

        expect(liveChannels.get(10)).toMatchObject({ models: 'keep', model_mapping: '{}' });
        expect(typeof liveChannels.get(10)?.model_mapping).toBe('string');
    });

    it('does not modify Portal when a channel write is only partially verified and can resume from a fresh preview', async () => {
        const initialPreview = await previewGlobalModelRetirement(model.id);
        mocks.updateChannel.mockImplementationOnce(async (updated: ReturnType<typeof channel>) => {
            liveChannels.set(updated.id, updated);
        });
        mocks.updateChannel.mockRejectedValueOnce(new Error('upstream rejected update'));

        await expect(applyGlobalModelRetirement(model.id, initialPreview.preview_token)).rejects.toMatchObject({
            code: 'channel_write_unverified',
            appliedChannelIds: [10],
        });
        expect(mocks.db.catalogModel.update).not.toHaveBeenCalled();

        const retryPreview = await previewGlobalModelRetirement(model.id);
        expect(retryPreview.channels.map(({ id }) => id)).toEqual([20]);
        const result = await applyGlobalModelRetirement(model.id, retryPreview.preview_token);
        expect(result.updated_channel_ids).toEqual([20]);
        expect(mocks.db.catalogModel.update).toHaveBeenCalledTimes(1);
    });

    it('rejects a stale preview before writing', async () => {
        const preview = await previewGlobalModelRetirement(model.id);
        liveChannels.get(10)!.model_mapping = JSON.stringify({ 'portal-model': 'changed-model' });

        await expect(applyGlobalModelRetirement(model.id, preview.preview_token)).rejects.toMatchObject({
            code: 'preview_stale',
        });
        expect(mocks.updateChannel).not.toHaveBeenCalled();
        expect(mocks.db.catalogModel.update).not.toHaveBeenCalled();
    });

    it('blocks removal when another Portal model uses the same channel route', async () => {
        mocks.db.catalogModel.findMany.mockResolvedValue([
            model,
            {
                ...model,
                id: 'model-2',
                slug: 'another-model',
                display_name: 'Another Model',
                upstream_map: { fast: { channel_id: 10, upstream_model: 'vendor-model' } },
            },
        ]);
        const preview = await previewGlobalModelRetirement(model.id);

        expect(preview.blockers).toEqual([
            {
                channel_id: 10,
                channel_name: 'channel-10',
                model_slug: 'another-model',
                model_name: 'Another Model',
                shared_identifiers: ['vendor-model'],
            },
        ]);
        await expect(applyGlobalModelRetirement(model.id, preview.preview_token)).rejects.toMatchObject({
            code: 'shared_route',
        });
        expect(mocks.updateChannel).not.toHaveBeenCalled();
        expect(mocks.db.catalogModel.update).not.toHaveBeenCalled();
    });
});
