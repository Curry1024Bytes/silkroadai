import { describe, expect, it, vi } from 'vitest';
import type { AdminPrincipal } from '@/lib/admin/auth';
import type { Prisma } from '@prisma/client';
import type { CostGroup, CostModel, CostRuleSave } from '@/lib/admin/pricing-cost-store';

vi.mock('@/lib/db', () => ({ prisma: {} }));
vi.mock('@/lib/admin/pricing-publish-lock', async () => ({
    ...(await vi.importActual<typeof import('@/lib/admin/pricing-publish-lock')>('@/lib/admin/pricing-publish-lock')),
    assertPricingCatalogWritable: vi.fn(),
}));

import { costMapping, saveCostRulesInTransaction } from '@/lib/admin/pricing-cost-store';

const modelId = '12345678-1234-4000-8000-123456789012';
const tenant = 'tenant-a';
const admin = { role: 'superadmin', tenant_id: tenant, user: { id: 'admin' } } as AdminPrincipal;
const candidate = { channel_id: 29, upstream_model: 'image-test' };
const group: CostGroup = {
    tenant_id: tenant,
    key: 'image',
    newapi_group: 'Image',
    is_default: true,
    enabled: true,
    tier_level: 1,
    newapi_channel_ids: [29],
};
const model: CostModel = {
    id: modelId,
    tenant_id: tenant,
    slug: 'image-test',
    modality: 'image',
    enabled: false,
    archived: false,
    pricing_draft: true,
    upstream_map: {},
    pending_upstream_map: { image: candidate },
};

const input: CostRuleSave = {
    model_id: modelId,
    tier: 'image',
    expected_revision: null,
    config: {
        version: 1,
        basis: 'image',
        currency: 'cny',
        credits_per_cny: 1,
        upstream_multiplier: 1,
        markup_percent: 0,
        source_note: '',
        token_rates: { input: null, output: null, cache_read: null, cache_write: null },
        variants: [
            {
                key: '1k',
                label: '1K',
                resolution: '1K',
                audio: 'any',
                reference_video: 'any',
                price: 0.025,
                minimum_units: 1,
                step_units: 1,
            },
        ],
    },
};

describe('purchase-cost drafts on pending routes', () => {
    it('validates pending mappings only for explicitly administrative reads', () => {
        expect(costMapping(model, 'image', [group], { allowPending: true })).toEqual(candidate);
        expect(() => costMapping(model, 'image', [group])).toThrow('模型或档次已停用');
        expect(() => costMapping(model, 'unknown', [group], { allowPending: true })).toThrow();
        expect(() => costMapping({ ...model, archived: true }, 'image', [group], { allowPending: true })).toThrow();
        expect(() =>
            costMapping({ ...model, pricing_draft: false }, 'image', [group], { allowPending: true }),
        ).toThrow();
        expect(() =>
            costMapping(model, 'image', [{ ...group, newapi_channel_ids: [30] }], { allowPending: true }),
        ).toThrow();
        expect(() =>
            costMapping(model, 'image', [{ ...group, tenant_id: 'another' }], { allowPending: true }),
        ).toThrow();
    });

    it('stores an image cost quote and its revision without modifying publication state', async () => {
        const revision = vi.fn();
        const create = vi.fn(async ({ data }) => ({
            ...data,
            id: 'rule',
            revision: 1,
            updated_at: new Date('2026-12-08T00:00:00Z'),
        }));
        const findModel = vi.fn(async () => model);
        const updateModel = vi.fn();
        const tx = {
            channelGroup: { findMany: async () => [group] },
            catalogModel: { findFirst: findModel, update: updateModel },
            platformMediaPricingRule: { findFirst: vi.fn(async () => null) },
            platformMediaPricingGroupRule: { findFirst: vi.fn(async () => null) },
            pricingCostRule: { findUnique: async () => null, create },
            pricingCostRuleRevision: { create: revision },
        } as unknown as Prisma.TransactionClient;
        const [saved] = await saveCostRulesInTransaction(tx, [input], admin);
        expect(saved).toMatchObject({
            model_id: modelId,
            tier: 'image',
            ...candidate,
            config: input.config,
            mapping_current: true,
        });
        expect(create).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining(candidate) });
        expect(revision).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining(candidate) });
        expect(updateModel).not.toHaveBeenCalled();
        expect(model).toMatchObject({ enabled: false, upstream_map: {} });
    });

    it('rejects stale mapping before a cost rule can be written', async () => {
        const create = vi.fn();
        const tx = {
            channelGroup: { findMany: async () => [{ ...group, newapi_channel_ids: [30] }] },
            catalogModel: { findFirst: async () => model },
            platformMediaPricingRule: { findFirst: vi.fn(async () => null) },
            platformMediaPricingGroupRule: { findFirst: vi.fn(async () => null) },
            pricingCostRule: { create },
        } as unknown as Prisma.TransactionClient;
        await expect(saveCostRulesInTransaction(tx, [input], admin)).rejects.toMatchObject({
            code: 'pricing_cost_mapping_invalid',
        });
        expect(create).not.toHaveBeenCalled();
    });
});
