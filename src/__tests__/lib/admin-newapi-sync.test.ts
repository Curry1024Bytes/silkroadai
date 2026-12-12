import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockCatalogGuard = vi.fn();
vi.mock('@/lib/admin/pricing-publish-lock', async () => ({
    ...(await vi.importActual<typeof import('@/lib/admin/pricing-publish-lock')>('@/lib/admin/pricing-publish-lock')),
    assertPricingCatalogWritable: (...args: unknown[]) => mockCatalogGuard(...args),
}));
import { PricingPublishError } from '@/lib/admin/pricing-publish-lock';
import type { NewApiSyncSource } from '@/lib/admin/newapi-sync-source';
import type { SyncGroup, SyncModel, SyncPrice } from '@/lib/admin/newapi-sync-plan';

const mocked = vi.hoisted(() => ({
    source: vi.fn(),
    db: {
        channelGroup: { findMany: vi.fn() },
        catalogModel: { findMany: vi.fn() },
        catalogPrice: { findMany: vi.fn() },
        $transaction: vi.fn(),
    },
}));
vi.mock('@/lib/db', () => ({ prisma: mocked.db }));
vi.mock('@/lib/admin/newapi-sync-source', () => ({ readNewApiSyncSource: mocked.source }));

import { applyNewApiSync, previewNewApiSync, promotePendingCatalogModels } from '@/lib/admin/newapi-sync';
import type { Prisma } from '@prisma/client';

const TENANT = 'tenant-a';
const FOREIGN = 'tenant-b';
const NOW = Date.parse('2026-09-11T08:00:00.000Z');
const OLD = new Date(NOW - 60_000);
type GroupRow = Omit<SyncGroup, 'updated_at'> & { tenant_id: string; updated_at: Date };
type ModelRow = Omit<SyncModel, 'updated_at'> & { tenant_id: string; updated_at: Date };
type PriceRow = Omit<SyncPrice, 'effective_from'> & { effective_from: Date; created_by?: string | null };
interface Store {
    groups: GroupRow[];
    models: ModelRow[];
    prices: PriceRow[];
}
interface ReadArgs {
    where: { tenant_id?: string; model?: { tenant_id: string } };
}
interface UpdateArgs<T> {
    where: { id: string; tenant_id: string; updated_at: Date };
    data: Partial<T>;
}
let store: Store;
let source: NewApiSyncSource;
let writes: string[];
let failPriceWrite: boolean;

function group(tenant = TENANT): GroupRow {
    return {
        id: `${tenant}-group`,
        tenant_id: tenant,
        key: 'sale',
        display_name: 'Sale',
        newapi_group: 'sale',
        newapi_channel_ids: [1],
        enabled: true,
        is_default: true,
        billing_unit: 'token',
        tier_level: 0,
        updated_at: OLD,
    };
}
function model(tenant = TENANT): ModelRow {
    return {
        id: `${tenant}-model`,
        tenant_id: tenant,
        slug: 'gpt-test',
        display_name: 'GPT Test',
        vendor: 'openai',
        modality: 'chat',
        enabled: true,
        archived: false,
        sort_order: 0,
        upstream_map: { sale: { channel_id: 1, upstream_model: 'gpt-test' } },
        pending_upstream_map: {},
        pricing_draft: false,
        updated_at: OLD,
    };
}
function price(tenant = TENANT): PriceRow {
    return {
        id: `${tenant}-price`,
        model_id: `${tenant}-model`,
        tier: 'sale',
        effective_from: OLD,
        input_cny_per_1m: 0.1234,
        output_cny_per_1m: 0.5678,
        per_image_cny: null,
        cost_cny_per_1m: 0.02,
    };
}
function dbFor(getStore: () => Store) {
    const update = <T extends { id: string; tenant_id: string; updated_at: Date }>(rows: T[], args: UpdateArgs<T>) => {
        const row = rows.find(
            (value) =>
                value.id === args.where.id &&
                value.tenant_id === args.where.tenant_id &&
                value.updated_at.getTime() === args.where.updated_at.getTime(),
        );
        if (!row) throw { code: 'P2025' };
        Object.assign(row, args.data, { updated_at: new Date(Date.now()) });
        return structuredClone(row);
    };
    return {
        channelGroup: {
            findMany: async ({ where }: ReadArgs) =>
                structuredClone(getStore().groups.filter((row) => row.tenant_id === where.tenant_id)),
            create: async ({ data }: { data: Omit<GroupRow, 'id' | 'updated_at'> }) => {
                writes.push('group:create');
                const row = { ...data, id: `new-group-${getStore().groups.length}`, updated_at: new Date(Date.now()) };
                getStore().groups.push(row);
                return structuredClone(row);
            },
            update: async (args: UpdateArgs<GroupRow>) => {
                writes.push('group:update');
                return update(getStore().groups, args);
            },
        },
        catalogModel: {
            findMany: async ({ where }: ReadArgs) =>
                structuredClone(getStore().models.filter((row) => row.tenant_id === where.tenant_id)),
            create: async ({ data }: { data: Omit<ModelRow, 'id' | 'updated_at'> }) => {
                writes.push('model:create');
                const row = { ...data, id: `new-model-${getStore().models.length}`, updated_at: new Date(Date.now()) };
                getStore().models.push(row);
                return structuredClone(row);
            },
            update: async (args: UpdateArgs<ModelRow>) => {
                writes.push('model:update');
                return update(getStore().models, args);
            },
        },
        catalogPrice: {
            findMany: async ({ where }: ReadArgs) => {
                const ids = new Set(
                    getStore()
                        .models.filter((row) => row.tenant_id === where.model?.tenant_id)
                        .map((row) => row.id),
                );
                return structuredClone(getStore().prices.filter((row) => ids.has(row.model_id)));
            },
            create: async ({ data }: { data: Omit<PriceRow, 'id' | 'effective_from'> }) => {
                writes.push('price:create');
                if (failPriceWrite) throw new Error('fixture database failure');
                const row = {
                    ...data,
                    id: `new-price-${getStore().prices.length}`,
                    effective_from: new Date(Date.now()),
                };
                getStore().prices.push(row);
                return structuredClone(row);
            },
        },
    };
}
function addExternalGroup() {
    source.groups.external = 'External';
    source.channels.push({ id: 13, name: 'External', status: 1, groups: ['external'], models: ['claude-new'] });
    source.prices.modelRatio = { ...(source.prices.modelRatio as object), 'claude-new': 1 };
    source.prices.completionRatio = { ...(source.prices.completionRatio as object), 'claude-new': 2 };
    source.prices.groupRatio = { sale: 1, external: 1 };
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubEnv('PORTAL_JWT_SECRET', 'local-fixture-preview-signature-secret');
    store = { groups: [group(), group(FOREIGN)], models: [model(), model(FOREIGN)], prices: [price(), price(FOREIGN)] };
    source = {
        channels: [{ id: 1, name: 'Sale', status: 1, groups: ['sale'], models: ['gpt-test', 'gpt-new'] }],
        groups: { sale: 'Sale' },
        prices: {
            modelRatio: { 'gpt-test': 2, 'gpt-new': 1 },
            completionRatio: { 'gpt-test': 3, 'gpt-new': 2 },
            modelPrice: {},
            groupRatio: { sale: 1 },
        },
    };
    writes = [];
    failPriceWrite = false;
    mocked.source.mockImplementation(async () => structuredClone(source));
    const liveDb = dbFor(() => store);
    mocked.db.channelGroup.findMany.mockImplementation(liveDb.channelGroup.findMany);
    mocked.db.catalogModel.findMany.mockImplementation(liveDb.catalogModel.findMany);
    mocked.db.catalogPrice.findMany.mockImplementation(liveDb.catalogPrice.findMany);
    // Copy-on-write transaction: earlier writes become visible only if the complete
    // callback succeeds. On an exception the independent working copy is discarded.
    mocked.db.$transaction.mockImplementation(async (callback: (tx: ReturnType<typeof dbFor>) => Promise<unknown>) => {
        const working = structuredClone(store);
        const result = await callback(dbFor(() => working));
        store = working;
        return result;
    });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
});

describe('new-api sync signed preview and transactional apply', () => {
    it('persists an unpriced draft, produces an idempotent preview, and promotes after verified pricing', async () => {
        source.prices.modelRatio = { 'gpt-test': 2 };
        source.prices.completionRatio = { 'gpt-test': 3 };
        const preview = await previewNewApiSync(TENANT);
        expect(preview.summary.models_pending).toBe(1);
        await applyNewApiSync(TENANT, 'admin-1', preview.preview_token);
        const draft = store.models.find((row) => row.slug === 'gpt-new')!;
        expect(draft).toMatchObject({
            enabled: false,
            pricing_draft: true,
            upstream_map: {},
            pending_upstream_map: { sale: { channel_id: 1, upstream_model: 'gpt-new' } },
        });
        expect(store.prices.some((row) => row.model_id === draft.id)).toBe(false);
        expect((await previewNewApiSync(TENANT)).items).toEqual([]);

        source.prices.modelRatio = { 'gpt-test': 2, 'gpt-new': 1 };
        source.prices.completionRatio = { 'gpt-test': 3, 'gpt-new': 2 };
        const tx = dbFor(() => store) as unknown as Prisma.TransactionClient;
        const count = await promotePendingCatalogModels(
            tx,
            TENANT,
            source,
            'admin-1',
            (row) => row.upstream_model === 'gpt-new',
        );
        expect(count).toBe(1);
        expect(draft).toMatchObject({
            enabled: true,
            pricing_draft: false,
            pending_upstream_map: {},
            upstream_map: { sale: { channel_id: 1, upstream_model: 'gpt-new' } },
        });
        expect(store.prices.find((row) => row.model_id === draft.id)).toMatchObject({
            tier: 'sale',
            created_by: 'admin-1',
        });
        expect(await promotePendingCatalogModels(tx, TENANT, source, 'admin-1', () => true)).toBe(0);
    });

    it.each(['archived', 'manual-disable'] as const)(
        'does not automatically publish a %s candidate',
        async (reason) => {
            source.channels[0].models = ['gpt-test'];
            Object.assign(store.models[0], {
                enabled: false,
                archived: reason === 'archived',
                pricing_draft: reason === 'archived',
                upstream_map: {},
                pending_upstream_map: { sale: { channel_id: 1, upstream_model: 'gpt-test' } },
            });
            const before = structuredClone(store);
            const tx = dbFor(() => store) as unknown as Prisma.TransactionClient;
            expect(await promotePendingCatalogModels(tx, TENANT, source, 'admin-1', () => true)).toBe(0);
            expect(store).toEqual(before);
        },
    );

    it('persists complete token tiers and cache prices, then produces an empty second preview', async () => {
        source.channels[0].models = ['gpt-test'];
        source.prices.billingMode = { 'gpt-test': 'tiered_expr' };
        source.prices.billingExpr = {
            'gpt-test':
                'len < 272000 ? tier("base", p * 5 + c * 30 + cr * 0.5) : tier("long", p * 10 + c * 45 + cr * 1)',
        };
        const preview = await previewNewApiSync(TENANT);
        expect(writes).toEqual([]);
        expect(preview.items.find((row) => row.kind === 'price')!.after.join(' ')).toContain('缓存读取');
        await applyNewApiSync(TENANT, 'admin-1', preview.preview_token);
        const saved = store.prices.at(-1)!;
        expect(saved.billing_details).toMatchObject({
            mode: 'tiered_token',
            tiers: [{ max_input_tokens: 272000 }, { min_input_tokens: 272000 }],
        });
        expect(saved.cost_cny_per_1m).toBe(0.02);
        expect(store.prices[0].billing_details).toBeUndefined();
        const next = await previewNewApiSync(TENANT);
        expect(next.items).toEqual([]);
        expect(next.unchanged.prices).toBe(1);
    });

    it('rejects a signed preview when only the billing expression changes', async () => {
        source.prices.billingMode = { 'gpt-test': 'tiered_expr' };
        source.prices.billingExpr = { 'gpt-test': 'tier("base", p * 5 + c * 30)' };
        const preview = await previewNewApiSync(TENANT);
        source.prices.billingExpr = { 'gpt-test': 'tier("base", p * 5 + c * 31)' };
        await expect(applyNewApiSync(TENANT, null, preview.preview_token)).rejects.toMatchObject({
            code: 'preview_stale',
        });
        expect(writes).toEqual([]);
    });

    it('prices image and video models only in groups configured for their billing units', async () => {
        source.channels[0].models = ['gpt-test'];
        source.groups.images = 'Images';
        source.groups.videos = 'Videos';
        source.prices.groupRatio = { sale: 1, images: 1, videos: 1 };
        store.groups.push(
            {
                ...group(),
                id: 'images-group',
                key: 'images',
                display_name: 'Images',
                newapi_group: 'images',
                newapi_channel_ids: [2],
                is_default: false,
                billing_unit: 'image',
            },
            {
                ...group(),
                id: 'videos-group',
                key: 'videos',
                display_name: 'Videos',
                newapi_group: 'videos',
                newapi_channel_ids: [3],
                is_default: false,
                billing_unit: 'second',
            },
        );
        source.channels.push(
            { id: 2, name: 'Images', status: 1, groups: ['images'], models: ['banana'] },
            { id: 3, name: 'Videos', status: 1, groups: ['videos'], models: ['video-test'] },
        );
        source.prices.imageResolutionPrice = { banana: { '1K': 0.5, '2K': 0.8, '4K': 1 } };
        source.prices.taskBillingPricing = {
            'video-test': { mode: 'per-second', resolution_prices: { '1080p': 1.5 } },
        };
        const preview = await previewNewApiSync(TENANT);
        expect(preview.warnings).toEqual([]);
        await applyNewApiSync(TENANT, null, preview.preview_token);
        const video = store.models.find((row) => row.slug === 'video-test')!;
        expect(video.modality).toBe('video');
        expect(store.models.find((row) => row.slug === 'banana')!.modality).toBe('image');
        const saved = store.prices.find((row) => row.model_id === video.id)!;
        expect(saved.per_image_cny).toBeNull();
        expect(saved.billing_details).toMatchObject({ mode: 'media', unit: 'cny_per_second' });
        expect((await previewNewApiSync(TENANT)).items).toEqual([]);
    });

    it('previews real changes without writes or a transaction', async () => {
        const before = structuredClone(store);
        const preview = await previewNewApiSync(TENANT);
        expect(preview.preview_token).toMatch(/^\d{13}\.[a-f0-9]{64}$/);
        expect(preview.items.some((row) => row.kind === 'model' && row.change === 'create')).toBe(true);
        expect(preview.summary).toMatchObject({ models_published: 1, prices_updated: 2 });
        expect(preview.blocked).toBeNull();
        expect(preview.items.some((row) => row.kind === 'price' && row.change === 'update')).toBe(true);
        expect(writes).toEqual([]);
        expect(store).toEqual(before);
        expect(mocked.db.$transaction).not.toHaveBeenCalled();
    });

    it.each(['portal', 'upstream'] as const)('rejects a preview after %s state changed', async (location) => {
        const preview = await previewNewApiSync(TENANT);
        if (location === 'portal') store.models[0].display_name = 'Edited by another admin';
        else source.channels[0].models.push('gpt-later');
        await expect(applyNewApiSync(TENANT, 'admin-1', preview.preview_token)).rejects.toMatchObject({
            code: 'preview_stale',
            status: 409,
        });
        expect(writes).toEqual([]);
        expect(mocked.source).toHaveBeenCalledTimes(2);
    });

    it('rejects expired previews before refreshing upstream or opening a transaction', async () => {
        const preview = await previewNewApiSync(TENANT);
        vi.advanceTimersByTime(10 * 60_000 + 1);
        await expect(applyNewApiSync(TENANT, 'admin-1', preview.preview_token)).rejects.toMatchObject({
            code: 'preview_stale',
        });
        expect(mocked.source).toHaveBeenCalledTimes(1);
        expect(mocked.db.$transaction).not.toHaveBeenCalled();
        expect(writes).toEqual([]);
    });

    it('rejects a preview that expires while fresh upstream metadata is being read', async () => {
        const preview = await previewNewApiSync(TENANT);
        vi.advanceTimersByTime(10 * 60_000 - 1);
        mocked.source.mockImplementationOnce(async () => {
            vi.advanceTimersByTime(2);
            return structuredClone(source);
        });
        await expect(applyNewApiSync(TENANT, 'admin-1', preview.preview_token)).rejects.toMatchObject({
            code: 'preview_stale',
        });
        expect(writes).toEqual([]);
    });

    it('rejects a forged signature and a token issued for another tenant', async () => {
        const preview = await previewNewApiSync(TENANT);
        const badToken = `${preview.preview_token.slice(0, 14)}${'0'.repeat(64)}`;
        for (const [tenant, token] of [
            [TENANT, badToken],
            [FOREIGN, preview.preview_token],
        ]) {
            await expect(applyNewApiSync(tenant, null, token)).rejects.toMatchObject({ code: 'preview_stale' });
        }
        expect(writes).toEqual([]);
    });

    it('appends price history once and refuses replaying the same successful preview', async () => {
        const preview = await previewNewApiSync(TENANT);
        const result = await applyNewApiSync(TENANT, 'admin-1', preview.preview_token);
        expect(result.applied).toEqual({ groups: 0, models: 1, prices: 2 });
        expect(store.prices).toContainEqual(price());
        expect(
            store.prices.find((row) => row.model_id === `${TENANT}-model` && row.id !== `${TENANT}-price`),
        ).toMatchObject({ cost_cny_per_1m: 0.02, created_by: 'admin-1' });
        const after = structuredClone(store);
        await expect(applyNewApiSync(TENANT, 'admin-1', preview.preview_token)).rejects.toMatchObject({
            code: 'preview_stale',
        });
        expect(store).toEqual(after);
        expect(mocked.db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
            isolationLevel: 'Serializable',
            timeout: 15000,
        });
    });

    it('keeps new groups disabled until the billing unit is configured, then publishes its models', async () => {
        addExternalGroup();
        const preview = await previewNewApiSync(TENANT);
        await applyNewApiSync(TENANT, null, preview.preview_token);
        expect(store.groups.find((row) => row.key === 'external')).toMatchObject({
            enabled: false,
            billing_unit: null,
            is_default: false,
            newapi_channel_ids: [13],
        });
        expect(store.models.find((row) => row.slug === 'claude-new')).toBeUndefined();
        const externalGroup = store.groups.find((row) => row.key === 'external')!;
        externalGroup.enabled = true;
        externalGroup.billing_unit = 'token';
        const secondPreview = await previewNewApiSync(TENANT);
        await applyNewApiSync(TENANT, null, secondPreview.preview_token);
        expect(store.models.find((row) => row.slug === 'claude-new')).toMatchObject({
            enabled: true,
            upstream_map: { external: { channel_id: 13, upstream_model: 'claude-new' } },
        });
        expect(store.models.find((row) => row.slug === 'gpt-new')?.enabled).toBe(true);
    });

    it('does not read or modify another tenant with the same tier key and model slug', async () => {
        const foreignBefore = {
            group: structuredClone(store.groups[1]),
            model: structuredClone(store.models[1]),
            price: structuredClone(store.prices[1]),
        };
        const preview = await previewNewApiSync(TENANT);
        expect(mocked.db.channelGroup.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { tenant_id: TENANT } }),
        );
        expect(mocked.db.catalogModel.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { tenant_id: TENANT } }),
        );
        expect(mocked.db.catalogPrice.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { model: { tenant_id: TENANT } } }),
        );
        await applyNewApiSync(TENANT, null, preview.preview_token);
        expect(store.groups.find((row) => row.tenant_id === FOREIGN)).toEqual(foreignBefore.group);
        expect(store.models.find((row) => row.tenant_id === FOREIGN)).toEqual(foreignBefore.model);
        expect(store.prices.filter((row) => row.model_id === `${FOREIGN}-model`)).toEqual([foreignBefore.price]);
    });

    it('rolls back groups and models already written when a later price write fails', async () => {
        addExternalGroup();
        const preview = await previewNewApiSync(TENANT);
        const before = structuredClone(store);
        failPriceWrite = true;
        await expect(applyNewApiSync(TENANT, 'admin-1', preview.preview_token)).rejects.toThrow(
            'fixture database failure',
        );
        expect(writes).toContain('group:create');
        expect(writes).toContain('model:create');
        expect(writes.at(-1)).toBe('price:create');
        expect(store).toEqual(before);
    });
});

describe('new-api sync keeps the catalog aligned', () => {
    it('re-points the registry and mappings together when a channel is replaced', async () => {
        source.channels = [{ ...source.channels[0], id: 14, models: ['gpt-test'] }];
        const beforePrices = structuredClone(store.prices);
        const preview = await previewNewApiSync(TENANT);
        await applyNewApiSync(TENANT, null, preview.preview_token);
        expect(store.groups.find((row) => row.tenant_id === TENANT)?.newapi_channel_ids).toEqual([14]);
        expect(store.models.find((row) => row.tenant_id === TENANT)?.upstream_map.sale.channel_id).toBe(14);
        expect(store.prices.slice(0, beforePrices.length)).toEqual(beforePrices);
    });

    it('unpublishes a model its channel no longer offers, keeping the model and price history', async () => {
        source.channels[0].models = ['gpt-new'];
        const before = structuredClone(store);
        const preview = await previewNewApiSync(TENANT);
        expect(preview.summary).toMatchObject({ models_unpublished: 1, models_published: 1 });
        await applyNewApiSync(TENANT, null, preview.preview_token);
        expect(store.models.find((row) => row.id === `${TENANT}-model`)).toMatchObject({
            enabled: false,
            upstream_map: model().upstream_map,
        });
        expect(store.prices.slice(0, before.prices.length)).toEqual(before.prices);
    });

    it('publishes an unpublished model at the live price, preserving cost and history', async () => {
        store.models[0].enabled = false;
        source.channels[0].models = ['gpt-test'];
        const before = structuredClone(store);
        const preview = await previewNewApiSync(TENANT);
        await applyNewApiSync(TENANT, 'admin-1', preview.preview_token);
        expect(writes).toEqual(['model:update', 'price:create']);
        expect(store.models[0].enabled).toBe(true);
        expect(store.prices.slice(0, before.prices.length)).toEqual(before.prices);
        expect(store.prices.at(-1)).toMatchObject({
            model_id: store.models[0].id,
            cost_cny_per_1m: before.prices[0].cost_cny_per_1m,
            created_by: 'admin-1',
        });
    });

    it('persists archive restoration when republishing and preserves other tenants', async () => {
        store.models[0].enabled = false;
        store.models[0].archived = true;
        store.models[1].archived = true;
        source.channels[0].models = ['gpt-test'];
        const foreign = structuredClone(store.models[1]);
        const preview = await previewNewApiSync(TENANT);
        expect(preview.items.find((item) => item.kind === 'model')?.after).toContain('取消归档，恢复模型管理列表显示');
        await applyNewApiSync(TENANT, 'admin-1', preview.preview_token);
        expect(store.models[0]).toMatchObject({ enabled: true, archived: false });
        expect(store.models[1]).toEqual(foreign);
    });

    it('rolls back archive restoration if the price write fails', async () => {
        store.models[0].enabled = false;
        store.models[0].archived = true;
        source.channels[0].models = ['gpt-test'];
        const before = structuredClone(store);
        const preview = await previewNewApiSync(TENANT);
        failPriceWrite = true;
        await expect(applyNewApiSync(TENANT, 'admin-1', preview.preview_token)).rejects.toThrow(
            'fixture database failure',
        );
        expect(store).toEqual(before);
    });

    it('rejects an old preview after the archive state changes', async () => {
        const preview = await previewNewApiSync(TENANT);
        store.models[0].archived = true;
        await expect(applyNewApiSync(TENANT, 'admin-1', preview.preview_token)).rejects.toMatchObject({
            code: 'preview_stale',
        });
        expect(writes).toEqual([]);
    });

    it('does not publish a fixed-price chat model into a token group', async () => {
        store.models[0].enabled = false;
        source.channels[0].models = ['gpt-test'];
        source.prices.modelPrice = { 'gpt-test': 0.12 };
        const preview = await previewNewApiSync(TENANT);
        expect(preview.items).toEqual([]);
        expect(preview.warnings.join(' ')).toContain('ModelPrice');
        await expect(applyNewApiSync(TENANT, null, preview.preview_token)).rejects.toMatchObject({
            code: 'nothing_to_sync',
        });
        expect(writes).toEqual([]);
    });

    it('publishes a token-priced image-modality model in a token group', async () => {
        store.models[0].enabled = false;
        store.models[0].modality = 'image';
        source.channels[0].models = ['gpt-test'];
        const preview = await previewNewApiSync(TENANT);
        expect(preview.items.some((row) => row.kind === 'model' && row.change === 'publish')).toBe(true);
        expect(preview.warnings).toEqual([]);
    });

    it('refuses to apply when the default tier would lose every channel', async () => {
        source.channels = [];
        const before = structuredClone(store);
        const preview = await previewNewApiSync(TENANT);
        expect(preview.blocked).toContain('默认档次');
        await expect(applyNewApiSync(TENANT, null, preview.preview_token)).rejects.toMatchObject({
            code: 'sync_blocked',
        });
        expect(writes).toEqual([]);
        expect(store).toEqual(before);
    });
});

it('blocks unified catalog synchronization before reads or writes while a price publication is active', async () => {
    const preview = await previewNewApiSync(TENANT);
    mockCatalogGuard.mockRejectedValueOnce(new PricingPublishError('pricing_publish_busy', 'busy'));
    await expect(applyNewApiSync(TENANT, null, preview.preview_token)).rejects.toMatchObject({
        code: 'pricing_publish_busy',
        status: 409,
    });
    expect(writes).toEqual([]);
});
