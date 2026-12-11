import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import type { OptionWrite } from '@/lib/admin/pricing-simple-core';

const model = 'gpt-image-2.6';
const tenant = '11111111-1111-4111-8111-111111111111';
const unrelated = '22222222-2222-4222-8222-222222222222';
const MODE = 'billing_setting.billing_mode';
const EXPR = 'billing_setting.billing_expr';
const state = vi.hoisted(() => ({
    coordinator: { active_job_id: null as string | null, image_publication: null as unknown },
    tenants: [] as Array<{ id: string; price_revision: number; partner_price_sync_pending: boolean }>,
    remote: {} as Record<string, unknown>,
    patch: vi.fn(),
}));

vi.mock('@/lib/newapi/client', () => ({
    getModelPricingConfigs: async (models: string[]) =>
        models.map((name) => ({
            model_name: name,
            version: JSON.stringify(state.remote),
            pricing: structuredClone(state.remote),
        })),
    getPricingPublishOptions: async () => options(),
    patchModelPricingConfigs: state.patch,
}));
vi.mock('@/lib/partner/image-price-publication', () => ({
    preparePartnerImagePricePublication: async () => {
        const row = state.tenants.find((item) => item.id === tenant)!;
        row.partner_price_sync_pending = true;
        row.price_revision++;
        return [{ tenantId: tenant, revision: row.price_revision }];
    },
}));
vi.mock('@/lib/admin/pricing-publish-lock', async () => ({
    ...(await vi.importActual<typeof import('@/lib/admin/pricing-publish-lock')>('@/lib/admin/pricing-publish-lock')),
    assertPricingCatalogWritable: async (_tx: unknown, args?: { imagePublicationJobId?: string }) => {
        if ((state.coordinator.active_job_id ?? undefined) !== args?.imagePublicationJobId)
            throw new Error('publication busy');
        return state.coordinator;
    },
}));
vi.mock('@/lib/db', () => ({ prisma: fixtureDb() }));

import {
    completeImagePublication,
    prepareImagePublication,
    recoverImagePublication,
    recoverInterruptedImagePublication,
} from '@/lib/admin/image-price-publication';
import { prisma } from '@/lib/db';

function options() {
    return Object.fromEntries(
        ['ModelPrice', 'ModelRatio', 'CompletionRatio', 'CacheRatio', 'CreateCacheRatio', MODE, EXPR].map((key) => [
            key,
            JSON.stringify(Object.hasOwn(state.remote, key) ? { [model]: state.remote[key] } : {}),
        ]),
    );
}

function fixtureDb() {
    const tx = {
        pricingPublishCoordinator: {
            findUnique: async () => structuredClone(state.coordinator),
            update: async ({ data }: { data: Partial<typeof state.coordinator> }) =>
                Object.assign(state.coordinator, data),
            updateMany: async ({
                data,
                where,
            }: {
                data: Partial<typeof state.coordinator>;
                where: { active_job_id: string };
            }) => {
                if (where.active_job_id !== state.coordinator.active_job_id) return { count: 0 };
                Object.assign(state.coordinator, data);
                return { count: 1 };
            },
        },
        tenant: {
            updateMany: async ({
                where,
                data,
            }: {
                where: { id: string; price_revision: number; partner_price_sync_pending: boolean };
                data: { price_revision: { increment: number }; partner_price_sync_pending: boolean };
            }) => {
                const row = state.tenants.find(
                    (item) =>
                        item.id === where.id &&
                        item.price_revision === where.price_revision &&
                        item.partner_price_sync_pending === where.partner_price_sync_pending,
                );
                if (!row) return { count: 0 };
                row.price_revision += data.price_revision?.increment ?? 0;
                row.partner_price_sync_pending = data.partner_price_sync_pending;
                return { count: 1 };
            },
        },
    };
    return {
        ...tx,
        $transaction: async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
            const coordinator = structuredClone(state.coordinator);
            const tenants = structuredClone(state.tenants);
            try {
                return await work(tx as unknown as Prisma.TransactionClient);
            } catch (error) {
                state.coordinator = coordinator;
                state.tenants = tenants;
                throw error;
            }
        },
    };
}

beforeEach(() => {
    state.coordinator = { active_job_id: null, image_publication: null };
    state.tenants = [
        { id: tenant, price_revision: 4, partner_price_sync_pending: false },
        { id: unrelated, price_revision: 7, partner_price_sync_pending: true },
    ];
    state.remote = { ModelPrice: 0.04, AudioRatio: 2 };
    state.patch.mockReset();
    state.patch.mockImplementation(
        async ([change]: Array<{ expected_version: string; pricing: Record<string, unknown> }>) => {
            if (change.expected_version !== JSON.stringify(state.remote)) throw new Error('stale');
            state.remote = structuredClone(change.pricing);
        },
    );
});

const tx = prisma as unknown as Prisma.TransactionClient;
const writes: OptionWrite[] = [
    { key: 'ModelPrice', entry: model, target: undefined, value: {} },
    { key: MODE, entry: model, target: 'tiered_expr', value: { [model]: 'tiered_expr' } },
    {
        key: EXPR,
        entry: model,
        target: 'tier("image", fixed(0.05)) * image_count',
        value: { [model]: 'tier("image", fixed(0.05)) * image_count' },
    },
];
async function prepare() {
    return prepareImagePublication(
        tx,
        {
            model_name: model,
            version: JSON.stringify(state.remote),
            pricing: structuredClone(state.remote),
        },
        options(),
        writes,
    );
}

describe('durable image price publication journal', () => {
    it.each([false, true])(
        'recovers an interrupted prepared publication (remote committed=%s)',
        async (remoteCommitted) => {
            const record = await prepare();
            expect(state.coordinator.active_job_id).toBe(record.id);
            expect(state.tenants[0]).toMatchObject({ partner_price_sync_pending: true, price_revision: 5 });
            if (remoteCommitted) state.remote = structuredClone(record.after);
            // The first process has exited. Recovery uses only persisted intent and remote state.
            (state.coordinator.image_publication as { startedAt: number }).startedAt = Date.now() - 200_000;
            await recoverInterruptedImagePublication();
            expect(state.remote).toEqual(record.before);
            expect(state.patch).toHaveBeenCalledTimes(remoteCommitted ? 1 : 0);
            expect(state.coordinator.active_job_id).toBeNull();
            expect(state.tenants[0]).toMatchObject({ partner_price_sync_pending: false, price_revision: 6 });
            expect(state.tenants[1]).toMatchObject({ partner_price_sync_pending: true, price_revision: 7 });
        },
    );

    it('leaves a platform-owned gate pending after journal recovery for outer pricing reconciliation', async () => {
        const record = await prepare();
        (state.coordinator.image_publication as typeof record).gates[0].platformOwned = true;
        state.remote = structuredClone(record.after);
        await recoverImagePublication(record.id);
        expect(state.remote).toEqual(record.before);
        expect(state.coordinator.active_job_id).toBeNull();
        expect(state.tenants[0]).toMatchObject({ partner_price_sync_pending: true, price_revision: 5 });
    });

    it('holds the gate for an independently changed model config and never overwrites that config', async () => {
        const record = await prepare();
        state.remote = { ...record.after, AudioRatio: 3 };
        await expect(recoverImagePublication(record.id)).rejects.toMatchObject({ code: 'pricing_image_unconfirmed' });
        expect(state.patch).not.toHaveBeenCalled();
        expect(state.tenants[0].partner_price_sync_pending).toBe(true);
        expect(state.coordinator.active_job_id).toBe(record.id);
    });

    it('does not restore a committed publication after local commit acknowledgement is lost', async () => {
        const record = await prepare();
        state.remote = structuredClone(record.after);
        await completeImagePublication(tx, record.id);
        await recoverInterruptedImagePublication();
        expect(state.remote).toEqual(record.after);
        expect(state.patch).not.toHaveBeenCalled();
        expect(state.tenants[0].partner_price_sync_pending).toBe(true);
    });
});
