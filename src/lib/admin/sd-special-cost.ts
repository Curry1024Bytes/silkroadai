import 'server-only';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { listSdSpecialSkuSpecs, SD_SPECIAL_GROUP } from '@/lib/sd-special-video';
import type { AdminPrincipal } from './auth';
import { calculateCostPricing, pricingCostConfigSchema } from './pricing-cost';
import { costMapping, saveCostRulesInTransaction, type CostDb } from './pricing-cost-store';
import type { PricingCostConfig } from './pricing-cost-types';
import { lockPricingPublisherReadOnly, PricingPublishError } from './pricing-publish-lock';
import { PLATFORM_TENANT_ID, tenantScope } from './tenant-scope';

type SkuSpec = ReturnType<typeof listSdSpecialSkuSpecs>[number];
type SdSpecialCost = { purchase: number | null; costRevision: number | null; channelId: number | null };
type CostUpdate = { sku: string; purchase: number; costRevision: number | null; channelId: number };
const specs = new Map(listSdSpecialSkuSpecs().map((spec) => [spec.sku, spec]));

function assertPlatformScope(admin: AdminPrincipal) {
    const scope = tenantScope(admin).tenant_id;
    if (scope && scope !== PLATFORM_TENANT_ID)
        throw new PricingPublishError('forbidden', '只有平台管理员可以维护 SD 特惠采购价。', 403);
}

async function loadGroups(db: CostDb) {
    const groups = await db.channelGroup.findMany({ where: { tenant_id: PLATFORM_TENANT_ID, enabled: true } });
    const matches = groups.filter((group) => group.newapi_group === SD_SPECIAL_GROUP && group.upstream_present);
    return { groups, group: matches.length === 1 ? matches[0] : null };
}

function purchaseFor(raw: unknown, spec: SkuSpec): number | null {
    const parsed = pricingCostConfigSchema.safeParse(raw);
    if (!parsed.success || parsed.data.basis !== 'video' || parsed.data.video_unit === 'million_tokens') return null;
    const candidates = parsed.data.variants.filter(
        (variant) => variant.resolution.toLowerCase() === spec.resolution && variant.audio === 'any',
    );
    const candidate =
        candidates.find((variant) => variant.reference_video === spec.reference) ??
        candidates.find((variant) => variant.reference_video === 'any');
    const line = calculateCostPricing(parsed.data).lines.find((line) => line.key === candidate?.key);
    return line?.cost ?? null;
}

export async function readSdSpecialCosts(
    admin: AdminPrincipal,
    db: CostDb = prisma,
): Promise<Map<string, SdSpecialCost>> {
    assertPlatformScope(admin);
    const { groups, group } = await loadGroups(db);
    const costs = new Map<string, SdSpecialCost>();
    if (!group) return costs;

    const rules = await db.pricingCostRule.findMany({
        where: {
            tier: group.key,
            model: { tenant_id: PLATFORM_TENANT_ID, slug: { in: [...specs.keys()] }, modality: 'video' },
        },
        include: { model: true },
    });
    for (const rule of rules) {
        const spec = specs.get(rule.model.slug)!;
        let channelId: number | null = null;
        try {
            const mapping = costMapping(rule.model, group.key, groups);
            if (mapping.upstream_model === spec.sku) channelId = mapping.channel_id;
        } catch {
            // Retain the revision so the operator can replace a stale quote when the route returns.
        }
        const current = channelId !== null && rule.channel_id === channelId && rule.upstream_model === spec.sku;
        costs.set(spec.sku, {
            purchase: current ? purchaseFor(rule.config, spec) : null,
            costRevision: rule.revision,
            channelId,
        });
    }
    return costs;
}

export async function saveSdSpecialCost(
    admin: AdminPrincipal,
    input: CostUpdate,
    tx?: Prisma.TransactionClient,
): Promise<SdSpecialCost> {
    assertPlatformScope(admin);
    const spec = specs.get(input.sku);
    if (!spec) throw new PricingPublishError('sd_special_sku_not_found', 'SD 特惠规格不存在。', 404);
    if (!Number.isFinite(input.purchase) || input.purchase <= 0)
        throw new PricingPublishError('sd_special_cost_invalid', '采购价必须是大于零的每秒人民币金额。', 400);

    const config: PricingCostConfig = {
        version: 1,
        basis: 'video',
        video_unit: 'second',
        currency: 'cny',
        credits_per_cny: 1,
        upstream_multiplier: 1,
        markup_percent: 0,
        source_note: '后台 SD 特惠定价录入',
        token_rates: { input: null, output: null, cache_read: null, cache_write: null },
        variants: [
            {
                key: 'second',
                label: `${spec.resolution} · ${spec.sku}`,
                resolution: spec.resolution,
                audio: 'any',
                reference_video: spec.reference,
                price: input.purchase,
                minimum_units: 1,
                step_units: 1,
            },
        ],
    };
    const validated = pricingCostConfigSchema.safeParse(config);
    if (!validated.success)
        throw new PricingPublishError('sd_special_cost_invalid', validated.error.issues[0].message, 400);

    const save = async (db: Prisma.TransactionClient) => {
        // The coordinator lock covers all topology checks and the cost update.
        await lockPricingPublisherReadOnly(db);
        const [{ groups, group }, model] = await Promise.all([
            loadGroups(db),
            db.catalogModel.findFirst({
                where: { tenant_id: PLATFORM_TENANT_ID, slug: input.sku, enabled: true, modality: 'video' },
            }),
        ]);
        if (!group || !model) throw new PricingPublishError('sd_special_cost_unmapped', 'SD 特惠规格尚未同步到目录。');
        const route = costMapping(model, group.key, groups);
        if (route.channel_id !== input.channelId || route.upstream_model !== input.sku)
            throw new PricingPublishError('sd_special_cost_route_changed', 'SD 特惠规格的渠道已变化，请刷新后重试。');
        const [rule] = await saveCostRulesInTransaction(
            db,
            [{ model_id: model.id, tier: group.key, expected_revision: input.costRevision, config }],
            admin,
        );
        return {
            purchase: purchaseFor(rule.config, spec),
            costRevision: rule.revision,
            channelId: rule.channel_id,
        };
    };

    return tx ? save(tx) : prisma.$transaction(save, { timeout: 30_000 });
}
