import 'server-only';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { parseCatalogBillingDetails } from '@/lib/models/catalog-pricing-details';
import { listSdSpecialSkuSpecs, SD_SPECIAL_GROUP } from '@/lib/sd-special-video';
import type { AdminPrincipal } from './auth';
import { costMapping } from './pricing-cost-store';
import { assertPricingCatalogWritable, PricingPublishError } from './pricing-publish-lock';
import { readSdSpecialCosts, saveSdSpecialCost } from './sd-special-cost';
import { assertLegacyMediaPricingWritable } from './classified-pricing-guard';
import { loadSdSpecialRetail, saveSdSpecialRetail, type SdSpecialRetailRow } from './sd-special-retail';
import { PLATFORM_TENANT_ID } from './tenant-scope';

type DB = Prisma.TransactionClient;
type Spec = ReturnType<typeof listSdSpecialSkuSpecs>[number];
type Edit = { sku: string; purchase?: number; retail?: number; costRevision: number | null; version: string | null };
type Cost = Awaited<ReturnType<typeof readSdSpecialCosts>> extends Map<string, infer T> ? T : never;

const specs = listSdSpecialSkuSpecs();
const groupsFor = (db: DB) => db.channelGroup.findMany({ where: { tenant_id: PLATFORM_TENANT_ID, enabled: true } });
const modelsFor = (db: DB, skus: string[], tier: string) =>
    db.catalogModel.findMany({
        where: { tenant_id: PLATFORM_TENANT_ID, slug: { in: skus } },
        include: {
            prices: {
                where: { tier, effective_from: { lte: new Date() } },
                orderBy: [{ effective_from: 'desc' }, { id: 'desc' }],
                take: 1,
                select: { billing_details: true, cost_cny_per_1m: true },
            },
        },
    });

type Group = Awaited<ReturnType<typeof groupsFor>>[number];
type Model = Awaited<ReturnType<typeof modelsFor>>[number];

function availableChannel(
    groups: Group[],
    tier: Group | undefined,
    model: Model | undefined,
    retail?: SdSpecialRetailRow,
) {
    const channelId = retail?.channel_id;
    if (!retail?.ready || !channelId || !tier?.newapi_channel_ids.includes(channelId)) return null;
    if (!model) return channelId;
    if (model.archived || model.modality !== 'video') return null;
    try {
        const mapping = costMapping(model, tier.key, groups);
        return mapping.channel_id === channelId && mapping.upstream_model === model.slug ? channelId : null;
    } catch {
        return null;
    }
}

function snapshotMatches(snapshot: unknown, price: number): boolean {
    try {
        const details = parseCatalogBillingDetails(snapshot);
        return (
            details?.mode === 'media' &&
            details.unit === 'cny_per_second' &&
            details.default_price === price &&
            !details.scheduled_discount &&
            Object.keys(details.resolution_prices).length === 0 &&
            Object.keys(details.reference_video_prices ?? {}).length === 0
        );
    } catch {
        return false;
    }
}

function labelRow(
    spec: Spec,
    groups: Group[],
    tier: Group | undefined,
    model: Model | undefined,
    price: SdSpecialRetailRow | undefined,
    cost: Cost | undefined,
) {
    const channel = availableChannel(groups, tier, model, price);
    const retail = price?.price_cny_per_second ?? null;
    return {
        ...spec,
        purchase: cost?.channelId === price?.channel_id ? (cost?.purchase ?? null) : null,
        costRevision: cost?.costRevision ?? null,
        retail,
        version: price?.version ?? null,
        ready: channel !== null,
        reason: channel === null ? (price?.reason ?? '该规格的渠道尚未同步到 Portal。') : null,
        catalogPending:
            channel !== null && retail !== null && !snapshotMatches(model?.prices[0]?.billing_details, retail),
    };
}

export async function loadSdSpecialPrices(admin: AdminPrincipal) {
    const groups = await groupsFor(prisma);
    const tier = groups.find((group) => group.newapi_group === SD_SPECIAL_GROUP);
    if (!tier) return specs.map((spec) => labelRow(spec, groups, tier, undefined, undefined, undefined));
    const skus = specs.map((spec) => spec.sku);
    const [models, prices, costs] = await Promise.all([
        modelsFor(prisma, skus, tier.key),
        loadSdSpecialRetail(tier.newapi_group, skus),
        readSdSpecialCosts(admin),
    ]);
    const byModel = new Map(models.map((model) => [model.slug, model]));
    const bySku = new Map(prices.map((price) => [price.sku, price]));
    return specs.map((spec) =>
        labelRow(spec, groups, tier, byModel.get(spec.sku), bySku.get(spec.sku), costs.get(spec.sku)),
    );
}

export async function saveSdSpecialPrices(
    admin: AdminPrincipal,
    edit: Edit,
    request: { ip: string | null; userAgent: string | null },
) {
    const spec = specs.find(({ sku }) => sku === edit.sku);
    if (!spec) throw new PricingPublishError('sd_sku_not_found', '该 SD 特惠规格不存在。', 404);
    return prisma.$transaction(
        async (tx) => {
            await assertPricingCatalogWritable(tx);
            const groups = await groupsFor(tx);
            const tier = groups.find((group) => group.newapi_group === SD_SPECIAL_GROUP);
            if (!tier) throw new PricingPublishError('sd_route_unavailable', 'SD 特惠分组尚未配置。');
            const [[model], [current]] = await Promise.all([
                modelsFor(tx, [spec.sku], tier.key),
                loadSdSpecialRetail(tier.newapi_group, [spec.sku]),
            ]);
            const channelId = availableChannel(groups, tier, model, current);
            if (!channelId || !current?.version)
                throw new PricingPublishError('sd_route_unavailable', '该规格的渠道或按秒计费配置尚未核验。');
            const retailChanged = edit.retail !== undefined && edit.retail !== current.price_cny_per_second;
            if (edit.retail !== undefined && edit.version !== current.version)
                throw new PricingPublishError('sd_retail_conflict', '售价或渠道配置已有变化，请刷新后再保存。');

            const record =
                model ??
                (await tx.catalogModel.create({
                    data: {
                        tenant_id: PLATFORM_TENANT_ID,
                        slug: spec.sku,
                        display_name: spec.sku,
                        vendor: 'bytedance',
                        modality: 'video',
                        upstream_map: { [tier.key]: { channel_id: channelId, upstream_model: spec.sku } },
                    },
                    select: { id: true },
                }));
            await assertLegacyMediaPricingWritable(tx, { tiers: [tier.key], modelIds: [record.id], units: ['second'] });
            const beforeCost = (await readSdSpecialCosts(admin, tx)).get(spec.sku);
            const cost =
                edit.purchase === undefined
                    ? beforeCost
                    : await saveSdSpecialCost(
                          admin,
                          {
                              sku: spec.sku,
                              channelId,
                              purchase: edit.purchase,
                              costRevision: edit.costRevision,
                          },
                          tx,
                      );
            const retail = edit.retail ?? current.price_cny_per_second;
            if (retail !== null && !snapshotMatches(model?.prices[0]?.billing_details, retail)) {
                await tx.catalogPrice.create({
                    data: {
                        model_id: record.id,
                        tier: tier.key,
                        billing_details: {
                            version: 1,
                            mode: 'media',
                            unit: 'cny_per_second',
                            default_price: retail,
                            resolution_prices: {},
                        },
                        cost_cny_per_1m: model?.prices[0]?.cost_cny_per_1m,
                        created_by: admin.user?.id ?? null,
                    },
                });
            }
            await tx.adminAuditLog.create({
                data: {
                    admin_user_id: admin.user?.id ?? null,
                    admin_email: admin.user?.email ?? null,
                    level: admin.viaBreakGlass ? 'break_glass' : 'super',
                    action: 'pricing_sd_special',
                    method: 'PUT',
                    path: '/api/admin/pricing/sd-special',
                    target: spec.sku,
                    params: JSON.stringify({
                        tier: tier.key,
                        before: { purchase: beforeCost?.purchase ?? null, retail: current.price_cny_per_second },
                        after: { purchase: cost?.purchase ?? null, retail },
                    }),
                    client_ip: request.ip,
                    user_agent: request.userAgent?.slice(0, 500) ?? null,
                },
            });
            const updated =
                retailChanged && edit.retail !== undefined
                    ? (
                          await saveSdSpecialRetail(tier.newapi_group, [
                              {
                                  sku: spec.sku,
                                  expected_version: current.version,
                                  price_cny_per_second: edit.retail,
                              },
                          ])
                      )[0]
                    : current;
            if (!updated?.ready || updated.channel_id !== channelId || updated.price_cny_per_second !== retail)
                throw new PricingPublishError('sd_retail_unconfirmed', '售价写入尚未确认，请刷新后核对。', 503);
            return {
                ...labelRow(spec, groups, tier, model, updated, cost && { ...cost, channelId }),
                catalogPending: false,
            };
        },
        { timeout: 75_000, maxWait: 5_000 },
    );
}
