import 'server-only';

import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { withPlatformMediaPartnerReprice } from '@/lib/partner/platform-media-publication';
import { fingerprint } from '@/lib/customer-pricing/math';
import { pricingCategoryForUnit, type PricingCategory } from '@/lib/pricing-categories';
import { SD_SPECIAL_GROUP } from '@/lib/sd-special-video';
import {
    AIGAS_SEEDANCE_CALL_GROUP,
    AIGAS_SEEDANCE_CALL_MODELS,
    isAigasSeedanceCallModel,
} from '@/lib/aigas-seedance-call';
import { getPricingPublishOptions } from '@/lib/newapi/client';
import { AIGAS_AUDIO_MODEL, catalogScheduledDiscount } from '@/lib/newapi/catalog-sync-advanced';
import { promotePendingCatalogModels } from './newapi-sync';
import { loadAudioCallRetail, saveAudioCallRetail } from './audio-call-retail';
import { loadAigasSeedanceCallRetail, saveAigasSeedanceCallRetail } from './aigas-seedance-call-retail';
import { assertPricingCatalogWritable, PricingPublishError, pricingPublishErrorResponse } from './pricing-publish-lock';
import { PLATFORM_TENANT_ID } from './tenant-scope';
import { costMapping, listCostRules } from './pricing-cost-store';
import { mediaProcurement } from './pricing-cost';
import type { StoredPricingCostRule } from './pricing-cost-types';
import { BASE_FX, canConvertImageComponentPrice, SimplePricingError, type BasePrice } from './pricing-simple-core';
import { buildImageResolutionExpression, IMAGE_RESOLUTIONS } from './pricing-image-expression';
import {
    loadSimplePricing,
    saveDirectVideoPrices,
    saveModel,
    savePurchaseRate,
    saveTier,
    type SimplePricingContext,
    type SimpleTier,
    type SimpleUpstreamModel,
} from './pricing-simple';
import { loadSdSpecialPrices, saveSdSpecialPrices } from './sd-special-pricing';
import { loadWanRetail, saveWanRetail, SdSpecialRetailError, type SdSpecialRetailRow } from './sd-special-retail';
import type { AdminPrincipal } from './auth';
import type {
    ClassifiedEdits,
    ClassifiedGroup,
    ClassifiedGroupEdit,
    ClassifiedPriceRow,
    ClassifiedRowEdit,
    ClassifiedUnit,
    ClassifiedView,
} from './pricing-classified-types';

const WAN = /^wan3\.0-(?:480p|720p|1080p)(?:-prime)?-官方版$/;
type FixedRule = Prisma.PlatformMediaPricingRuleGetPayload<Record<string, never>>;
type Route = { channel_id: number; upstream_model: string };
type Row = {
    public: ClassifiedPriceRow;
    modelId: string;
    tier: SimpleTier;
    source: SimpleUpstreamModel;
    route: Route;
    fixed: FixedRule | undefined;
    whole: FixedRule | undefined;
    second?: SdSpecialRetailRow;
    audioVersion?: string;
    callVersion?: string;
    callPending?: boolean;
    sd?: Awaited<ReturnType<typeof loadSdSpecialPrices>>[number];
};
type Group = { public: ClassifiedGroup; tier: SimpleTier; unit?: ClassifiedUnit; rows: Row[] };

const rowId = (modelId: string, tier: string, condition: string) => JSON.stringify([modelId, tier, condition]);
const groupId = (tier: string, category: PricingCategory) => JSON.stringify([tier, category]);
const finitePrice = (value: number): number => Number(value.toFixed(8));
const same = (left: number | null, right: number | null): boolean =>
    left === right || (left !== null && right !== null && Math.abs(left - right) < 1e-8);

function procurement(rule: StoredPricingCostRule | undefined, unit: ClassifiedUnit, condition: string): number | null {
    return rule?.mapping_current ? mediaProcurement(rule.config, unit, condition) : null;
}

function sourceCells(base: BasePrice | null, ratio: number | null, modality: string) {
    const amount = (price: number) => (ratio === null ? null : finitePrice(price * ratio * BASE_FX));
    if (base?.mode === 'video_token') {
        return base.cells.map(({ resolution, video_input, price }) => ({
            unit: 'million_tokens' as const,
            condition: `${resolution}·${video_input}`,
            label: `${resolution} · ${video_input === 'video' ? '有参考视频' : '无参考视频'}`,
            retail: amount(price),
        }));
    }
    if (base?.mode === 'image_resolution') {
        return base.cells.map(({ resolution, price }) => ({
            unit: 'image' as const,
            condition: resolution.toLowerCase(),
            label: resolution,
            retail: amount(price),
        }));
    }
    if (base?.mode === 'per_call')
        return [
            {
                unit: modality === 'image' ? ('image' as const) : ('call' as const),
                condition: '',
                label: '',
                retail: amount(base.price),
            },
        ];
    return [];
}

async function loadState(admin: AdminPrincipal) {
    const [view, catalog, topology, costRules, fixedRules, markupRules, options] = await Promise.all([
        loadSimplePricing(admin),
        prisma.catalogModel.findMany({
            where: {
                tenant_id: PLATFORM_TENANT_ID,
                archived: false,
                OR: [{ enabled: true }, { pricing_draft: true, slug: { in: [...AIGAS_SEEDANCE_CALL_MODELS] } }],
            },
        }),
        prisma.channelGroup.findMany({ where: { tenant_id: PLATFORM_TENANT_ID, enabled: true } }),
        listCostRules(admin),
        prisma.platformMediaPricingRule.findMany({ where: { model: { tenant_id: PLATFORM_TENANT_ID } } }),
        prisma.platformMediaPricingGroupRule.findMany(),
        getPricingPublishOptions(),
    ]);
    const catalogById = new Map(catalog.map((model) => [model.id, model]));
    const tierByKey = new Map(view.tiers.map((tier) => [tier.key, tier]));
    const fixedById = new Map(fixedRules.map((rule) => [rowId(rule.model_id, rule.tier, rule.condition), rule]));
    const legacyCosts = new Map(costRules.map((rule) => [JSON.stringify([rule.model_id, rule.tier]), rule]));
    const groups = new Map<string, Group>();
    const sd = view.tiers.some((tier) => tier.newapi_group === SD_SPECIAL_GROUP)
        ? await loadSdSpecialPrices(admin)
        : [];
    const sdBySku = new Map(sd.map((row) => [row.sku, row]));
    const wanRows = await Promise.all(
        view.tiers.map(async (tier) => {
            const names = view.upstream_models
                .filter(
                    (model) =>
                        WAN.test(model.name) &&
                        model.used_by.some((use) => use.tier === tier.key && catalogById.has(use.model_id)),
                )
                .map((model) => model.name);
            return [tier.key, names.length ? await loadWanRetail(tier.newapi_group, names) : []] as const;
        }),
    );
    const wanByTier = new Map(wanRows.map(([tier, rows]) => [tier, new Map(rows.map((row) => [row.sku, row]))]));
    const callTier = view.tiers.find((tier) => tier.newapi_group === AIGAS_SEEDANCE_CALL_GROUP);
    const callModels = [
        ...new Set(
            view.upstream_models.filter((model) => isAigasSeedanceCallModel(model.name)).map((model) => model.name),
        ),
    ];
    const callRetail =
        callTier && callModels.length
            ? await loadAigasSeedanceCallRetail(AIGAS_SEEDANCE_CALL_GROUP, callModels).catch(() => [])
            : [];
    const callBySku = new Map<string, (typeof callRetail)[number]>(callRetail.map((row) => [row.sku, row]));

    function classified(tier: SimpleTier, category: PricingCategory, unit?: ClassifiedUnit) {
        const id = groupId(tier.key, category);
        let group = groups.get(id);
        if (!group) {
            const markup =
                unit === undefined
                    ? undefined
                    : markupRules.find((rule) => rule.tier === tier.key && rule.unit === unit);
            group = {
                public: {
                    id,
                    key: tier.key,
                    display_name: tier.display_name,
                    category,
                    purchase_rate: tier.purchase_rate,
                    retail_rate: tier.ratio,
                    sale_rules_managed: tier.sale_rules_managed,
                    markup_percent: markup ? Number(markup.markup_percent) : null,
                    expected_state: '',
                    can_edit_markup: false,
                    can_edit_purchase_rate: unit === undefined,
                    rows: [],
                    models: [],
                },
                tier,
                unit,
                rows: [],
            };
            groups.set(id, group);
        }
        return group;
    }

    const liveModels = new Map(view.models.map((model) => [model.id, model]));
    for (const source of view.upstream_models) {
        for (const use of source.used_by) {
            const model = catalogById.get(use.model_id);
            const tier = tierByKey.get(use.tier);
            if (!model || !tier) continue;
            const isCall = isAigasSeedanceCallModel(source.name);
            if (
                (isCall || isAigasSeedanceCallModel(model.slug) || tier.newapi_group === AIGAS_SEEDANCE_CALL_GROUP) &&
                (!isCall ||
                    model.slug !== source.name ||
                    tier.newapi_group !== AIGAS_SEEDANCE_CALL_GROUP ||
                    model.modality !== 'video')
            )
                continue;
            let route: Route;
            try {
                route = costMapping(model, tier.key, topology, { allowPending: isCall });
                if (route.upstream_model !== source.name) continue;
            } catch {
                continue;
            }
            const second = wanByTier.get(tier.key)?.get(source.name);
            const sdPrice = tier.newapi_group === SD_SPECIAL_GROUP ? sdBySku.get(source.name) : undefined;
            const scheduled = Boolean(
                catalogScheduledDiscount(options['billing_setting.scheduled_discount'], source.name),
            );
            const convertible =
                model.modality === 'image' &&
                !source.base &&
                !source.read_only &&
                source.used_by.length === 1 &&
                !tier.sale_rules_managed &&
                !scheduled &&
                !!tier.ratio &&
                canConvertImageComponentPrice(options, source.name);
            let cells =
                sdPrice || second
                    ? [
                          {
                              unit: 'second' as const,
                              condition: '',
                              label: '',
                              retail: sdPrice?.retail ?? second?.price_cny_per_second ?? null,
                          },
                      ]
                    : sourceCells(source.base_by_tier?.[tier.key] ?? source.base, tier.ratio, model.modality);
            let audioVersion: string | undefined;
            let callVersion: string | undefined;
            let callPending = false;
            if (source.read_only_kind === 'plugin' && model.modality === 'audio') {
                const live = liveModels
                    .get(model.id)
                    ?.cells.find(
                        (cell) => cell.tier === tier.key && cell.upstream_model === source.name && !cell.pending,
                    );
                const price = live?.expected?.billing_details;
                if (price?.mode === 'media' && price.unit === 'cny_per_request' && price.default_price != null) {
                    cells = [{ unit: 'call', condition: '', label: '', retail: price.default_price }];
                    const group = topology.find((entry) => entry.id === tier.id);
                    if (
                        source.name === AIGAS_AUDIO_MODEL &&
                        model.slug === source.name &&
                        group?.billing_unit === 'call' &&
                        Number(group.partner_call_base_cny) > 0 &&
                        tier.ratio === 1 &&
                        !tier.customer_overrides &&
                        !tier.sale_rules_managed &&
                        !scheduled &&
                        source.used_by.length === 1
                    ) {
                        const audio = await loadAudioCallRetail(tier.newapi_group, route.channel_id).catch(() => null);
                        if (audio?.price === price.default_price) audioVersion = audio.version;
                    }
                }
            }
            if (isCall) {
                const live = liveModels
                    .get(model.id)
                    ?.cells.find((cell) => cell.tier === tier.key && cell.upstream_model === source.name);
                const price = live?.expected?.billing_details;
                const verified = callBySku.get(source.name);
                const livePrice =
                    price?.mode === 'media' && price.unit === 'cny_per_request' ? price.default_price : null;
                const owner = topology.find((entry) => entry.key === tier.key);
                callPending = live?.pending === true;
                if (
                    source.read_only_kind === 'plugin' &&
                    live &&
                    tier.ratio === 1 &&
                    !tier.customer_overrides &&
                    owner?.billing_unit === 'call' &&
                    owner.newapi_group === tier.newapi_group &&
                    owner.newapi_channel_ids.length === 1 &&
                    owner.newapi_channel_ids[0] === route.channel_id &&
                    verified?.ready &&
                    verified.channel_id === route.channel_id &&
                    verified.price === livePrice &&
                    (livePrice !== null || (callPending && !live.catalog && live.issue === 'formula'))
                ) {
                    callVersion = verified.version ?? undefined;
                }
                cells = [{ unit: 'call', condition: '', label: '', retail: livePrice }];
            }
            if (!cells.length) {
                const category = model.modality === 'chat' ? 'text' : 'component_token';
                classified(tier, category).public.models!.push({
                    model: source.name,
                    display_name: model.display_name,
                    ...(convertible && { can_convert_image: true }),
                });
                if (!convertible) continue;
                // Keep the live Token editor until an explicit, complete per-request conversion is saved.
                cells = IMAGE_RESOLUTIONS.map((resolution) => ({
                    unit: 'image' as const,
                    condition: resolution.toLowerCase(),
                    label: resolution,
                    retail: null,
                }));
            }
            const legacy = legacyCosts.get(JSON.stringify([model.id, tier.key]));
            const multiple = cells.some((cell) => cell.condition !== '');
            const whole = multiple ? fixedById.get(rowId(model.id, tier.key, '')) : undefined;
            const wholeRule =
                whole &&
                whole.unit === cells[0].unit &&
                whole.channel_id === route.channel_id &&
                whole.upstream_model === source.name
                    ? whole
                    : undefined;
            const allCells = multiple
                ? [{ unit: cells[0].unit, condition: '', label: '整模型', retail: null }, ...cells]
                : cells;
            for (const cell of allCells) {
                const isWholeModel = multiple && !cell.condition;
                const group = classified(tier, pricingCategoryForUnit(cell.unit), cell.unit);
                const id = rowId(model.id, tier.key, cell.condition);
                const stored = fixedById.get(id);
                const fixed =
                    stored &&
                    stored.unit === cell.unit &&
                    stored.channel_id === route.channel_id &&
                    stored.upstream_model === source.name
                        ? stored
                        : undefined;
                const recorded = isWholeModel
                    ? null
                    : (sdPrice?.purchase ?? procurement(legacy, cell.unit, cell.condition));
                const canEdit =
                    (!isCall || Boolean(callVersion)) &&
                    source.used_by.length === 1 &&
                    !tier.sale_rules_managed &&
                    !scheduled &&
                    (sdPrice
                        ? sdPrice.ready && Boolean(sdPrice.version) && sdPrice.retail !== null
                        : second
                          ? Boolean(
                                second.ready &&
                                second.version &&
                                second.channel_id === route.channel_id &&
                                second.price_cny_per_second !== null,
                            )
                          : Boolean(
                                tier.ratio &&
                                (convertible || isWholeModel || cell.retail !== null || Boolean(callVersion)) &&
                                (source.base?.mode === 'video_token'
                                    ? source.read_only_kind !== 'time_of_day' &&
                                      source.read_only_kind !== 'request_rule'
                                    : !source.read_only || Boolean(audioVersion) || Boolean(callVersion)),
                            ));
                const priceRow: ClassifiedPriceRow = {
                    id,
                    model: source.name,
                    display_name: model.display_name,
                    unit: cell.unit,
                    condition: cell.condition,
                    label: cell.label,
                    recorded_purchase: recorded,
                    purchase: fixed?.purchase_fixed_cny != null ? Number(fixed.purchase_fixed_cny) : recorded,
                    retail: isWholeModel ? NumberOrNull(fixed?.retail_fixed_cny) : cell.retail,
                    ...(isWholeModel && { is_whole_model: true }),
                    ...(convertible && { pending_image_conversion: true }),
                    purchase_source:
                        fixed?.purchase_fixed_cny != null ? 'manual' : recorded !== null ? 'recorded' : null,
                    retail_source:
                        fixed?.retail_fixed_cny != null
                            ? 'manual'
                            : !isWholeModel && wholeRule?.retail_fixed_cny != null
                              ? 'model'
                              : !isWholeModel && group.public.markup_percent !== null
                                ? 'markup'
                                : 'live',
                    can_edit_purchase: !isWholeModel,
                    can_edit_retail: canEdit,
                    expected_state: '',
                    ...(!canEdit && { reason: '当前公式、渠道或分组售价不支持独立改写，请核对计费配置。' }),
                };
                const intendedRetail =
                    fixed?.retail_fixed_cny != null
                        ? Number(fixed.retail_fixed_cny)
                        : wholeRule?.retail_fixed_cny != null
                          ? Number(wholeRule.retail_fixed_cny)
                          : group.public.markup_percent !== null && priceRow.purchase !== null
                            ? finitePrice(priceRow.purchase * (1 + group.public.markup_percent / 100))
                            : null;
                if (
                    !convertible &&
                    !isWholeModel &&
                    group.public.markup_percent !== null &&
                    !fixed?.retail_fixed_cny &&
                    !wholeRule?.retail_fixed_cny &&
                    (intendedRetail === null || !same(intendedRetail, priceRow.retail))
                ) {
                    priceRow.retail_drift = true;
                    if (intendedRetail !== null) priceRow.intended_retail = intendedRetail;
                    priceRow.reason = '当前计费售价尚未与已保存的分组加价一致。请核对采购价并重新保存分组定价。';
                } else if (
                    !convertible &&
                    !isWholeModel &&
                    (fixed?.retail_fixed_cny != null || wholeRule?.retail_fixed_cny != null) &&
                    !same(intendedRetail, priceRow.retail)
                ) {
                    priceRow.retail_drift = true;
                    if (intendedRetail !== null) priceRow.intended_retail = intendedRetail;
                    priceRow.reason = '当前计费售价尚未与记录的固定金额一致，请重新确认并保存。';
                }
                priceRow.expected_state = fingerprint([
                    route,
                    convertible,
                    priceRow.purchase,
                    priceRow.recorded_purchase,
                    priceRow.retail,
                    fixed?.updated_at.toISOString() ?? null,
                    fixed?.retail_fixed_cny?.toString() ?? null,
                    wholeRule?.retail_fixed_cny?.toString() ?? null,
                    group.public.markup_percent,
                    tier.ratio,
                    tier.purchase_rate,
                    sdPrice?.version ?? second?.version ?? audioVersion ?? source.state,
                    ...(isCall ? [callVersion, callPending] : []),
                    canEdit,
                ]);
                const row: Row = {
                    public: priceRow,
                    modelId: model.id,
                    tier,
                    source,
                    route,
                    fixed,
                    whole: wholeRule,
                    ...(sdPrice ? { sd: sdPrice } : {}),
                    ...(second ? { second } : {}),
                    ...(audioVersion && { audioVersion }),
                    ...(callVersion && { callVersion, callPending }),
                };
                group.rows.push(row);
            }
        }
    }
    for (const group of groups.values()) {
        group.public.rows = group.rows.map((row) => row.public);
        const homogeneous = [...groups.values()]
            .filter((candidate) => candidate.tier.key === group.tier.key)
            .every(
                (candidate) => !candidate.unit || candidate.rows.every((row) => row.public.pending_image_conversion),
            );
        // Text and component-token rows can coexist in one group and share the same native multiplier.
        // Keep the text category as the sole editor when both categories are present.
        const duplicateGroupControls =
            group.public.category === 'component_token' && groups.has(groupId(group.tier.key, 'text'));
        if (!group.unit && (!homogeneous || duplicateGroupControls)) {
            group.public.sale_rules_managed = true;
            group.public.can_edit_purchase_rate = false;
        }
        group.public.can_edit_markup = Boolean(
            group.unit && group.rows.length && group.rows.every((row) => row.public.can_edit_retail),
        );
        group.public.expected_state = fingerprint([
            group.tier.id,
            group.public.category,
            group.public.retail_rate,
            group.public.purchase_rate,
            group.public.markup_percent,
            group.rows.map((row) => row.public.expected_state),
            group.public.models,
        ]);
    }
    return { groups };
}

export async function loadClassifiedPricing(admin: AdminPrincipal): Promise<ClassifiedView> {
    return { groups: [...(await loadState(admin)).groups.values()].map((group) => group.public) };
}

type ModelEdit = {
    row: Row;
    proposedPurchase: number | null;
    storedPurchase: number | null;
    storedRetail: number | null;
    target: number | null;
    changed: boolean;
};

function planRow(
    row: Row,
    edit: ClassifiedRowEdit | undefined,
    markup: number | null,
    markupChanged: boolean,
    wholeEdit: ClassifiedRowEdit | undefined,
): ModelEdit {
    const storedPurchase =
        edit && edit.purchase !== undefined ? edit.purchase : NumberOrNull(row.fixed?.purchase_fixed_cny);
    const purchase = storedPurchase ?? row.public.recorded_purchase;
    const storedRetail = edit && edit.retail !== undefined ? edit.retail : NumberOrNull(row.fixed?.retail_fixed_cny);
    if (row.public.is_whole_model) {
        if (edit?.purchase !== undefined)
            throw new PricingPublishError('pricing_cost_scope', '请分别填写各规格的采购价。', 400);
        if (edit?.retail !== undefined && !row.public.can_edit_retail)
            throw new PricingPublishError('pricing_model_unavailable', '该模型暂不支持修改售价。');
        return {
            row,
            proposedPurchase: null,
            storedPurchase: null,
            storedRetail,
            target: null,
            changed: !!edit?.convert_to_image || edit?.retail !== undefined,
        };
    }
    const wholeAmount = wholeEdit?.retail !== undefined ? wholeEdit.retail : NumberOrNull(row.whole?.retail_fixed_cny);
    const inherited = storedRetail === null && wholeAmount === null && markup !== null;
    const touchesPrice =
        wholeEdit?.convert_to_image ||
        edit?.retail !== undefined ||
        (storedRetail === null && wholeEdit?.retail !== undefined) ||
        (inherited && (markupChanged || edit?.purchase !== undefined));
    if (touchesPrice && !row.public.can_edit_retail)
        throw new PricingPublishError('pricing_model_unavailable', `${row.public.display_name} 暂不支持修改售价。`);
    if (touchesPrice && inherited && purchase === null)
        throw new PricingPublishError(
            'pricing_cost_missing',
            `${row.public.display_name} ${row.public.label} 未填写采购价。`,
            400,
        );
    const target = touchesPrice
        ? (storedRetail ??
          wholeAmount ??
          (inherited && purchase !== null ? finitePrice(purchase * (1 + markup! / 100)) : row.public.retail))
        : row.public.retail;
    return {
        row,
        proposedPurchase: purchase,
        storedPurchase,
        storedRetail,
        target,
        changed: edit !== undefined || (touchesPrice && !same(target, row.public.retail)),
    };
}

function NumberOrNull(value: { toNumber(): number } | null | undefined): number | null {
    return value?.toNumber() ?? null;
}

function priceCoefficient(price: number, ratio: number) {
    const result = Number((price / (ratio * BASE_FX)).toFixed(8));
    if (!(result > 0) || Math.abs(result * ratio * BASE_FX - price) > 1e-8)
        throw new PricingPublishError('pricing_sale_precision', '售价超过当前计费公式可表示的精度。', 400);
    return result;
}

function prepareImageConversion(rows: ModelEdit[], whole: Row) {
    const cells = IMAGE_RESOLUTIONS.map((resolution) => {
        const edit = rows.find(
            ({ row }) => row.modelId === whole.modelId && row.public.condition === resolution.toLowerCase(),
        );
        if (!edit?.target)
            throw new PricingPublishError(
                'pricing_sale_invalid',
                `${whole.public.display_name} 缺少 ${resolution} 按次售价，请填写售价或设置采购加价。`,
                400,
            );
        return { resolution, price: priceCoefficient(edit.target, whole.tier.ratio!) };
    });
    try {
        buildImageResolutionExpression(cells);
    } catch (error) {
        throw new PricingPublishError(
            'pricing_sale_invalid',
            error instanceof Error ? error.message : '图片规格定价无效。',
            400,
        );
    }
    return { mode: 'image_resolution' as const, cells, fallbackResolution: '4K' as const };
}

async function publishSeedanceCall(context: SimplePricingContext, edit: ModelEdit, version: string) {
    const { row } = edit;
    const price = edit.target!;
    const sku = row.source.name;
    const actor = context.admin.user?.id ?? null;
    const audit = {
        admin_user_id: actor,
        admin_email: context.admin.user?.email ?? null,
        level: context.admin.viaBreakGlass ? 'break_glass' : 'super',
        method: 'POST',
        path: '/api/admin/pricing/classified',
        client_ip: context.ip,
        user_agent: context.userAgent?.slice(0, 500) ?? null,
    };
    const uncertain = () =>
        new PricingPublishError(
            'seedance_call_price_unconfirmed',
            '该型号存在未确认的价格发布，请先核对原请求、实际计费与目录记录，勿重复提交。',
            502,
        );
    let intent: string | undefined;
    try {
        await prisma.$transaction(
            async (tx) => {
                await assertPricingCatalogWritable(tx);
                const last = await tx.adminAuditLog.findFirst({
                    where: { action: 'seedance_call_price_intent', target: sku },
                    orderBy: { created_at: 'desc' },
                    select: { id: true },
                });
                if (
                    last &&
                    !(await tx.adminAuditLog.findFirst({
                        where: {
                            action: { in: ['seedance_call_price_confirmed', 'seedance_call_price_rejected'] },
                            target: last.id,
                        },
                        select: { id: true },
                    }))
                )
                    throw uncertain();
                if (
                    await tx.catalogPrice.findFirst({
                        where: { model_id: row.modelId, tier: row.tier.key, effective_from: { gt: new Date() } },
                        select: { id: true },
                    })
                )
                    throw new PricingPublishError('pricing_scheduled', '此型号已有未来生效的售价，请先核对排期。');

                const saved = await saveAigasSeedanceCallRetail(
                    row.tier.newapi_group,
                    sku,
                    version,
                    price,
                    async () => {
                        // Separate commit: retain the request identity even if the remote or local commit is ambiguous.
                        const record = await prisma.adminAuditLog.create({
                            data: {
                                ...audit,
                                action: 'seedance_call_price_intent',
                                target: sku,
                                params: JSON.stringify({
                                    version,
                                    before: row.public.retail,
                                    after: price,
                                    tier: row.tier.key,
                                    channel_id: row.route.channel_id,
                                    model_id: row.modelId,
                                }),
                            },
                        });
                        intent = record.id;
                    },
                );
                if (saved.row.channel_id !== row.route.channel_id || saved.row.price !== price) throw uncertain();
                if (row.callPending) {
                    const promoted = await promotePendingCatalogModels(
                        tx,
                        PLATFORM_TENANT_ID,
                        saved.source,
                        actor,
                        (entry) => entry.tier === row.tier.key && entry.upstream_model === sku,
                    );
                    if (promoted !== 1) throw uncertain();
                } else {
                    await tx.catalogPrice.create({
                        data: {
                            model_id: row.modelId,
                            tier: row.tier.key,
                            billing_details: {
                                version: 1,
                                mode: 'media',
                                unit: 'cny_per_request',
                                default_price: price,
                                resolution_prices: {},
                            },
                            created_by: actor,
                        },
                    });
                }
                await persistEdit(tx, edit);
                if (intent)
                    await tx.adminAuditLog.create({
                        data: {
                            ...audit,
                            action: 'seedance_call_price_confirmed',
                            target: intent,
                            params: JSON.stringify({ sku, price, version: saved.row.version }),
                        },
                    });
            },
            { timeout: 75_000, maxWait: 5000 },
        );
    } catch (error) {
        if (intent) {
            if (!(
                error instanceof PricingPublishError &&
                ['seedance_call_price_stale', 'seedance_call_price_rejected'].includes(error.code)
            ))
                throw uncertain();
            await prisma.adminAuditLog.create({
                data: {
                    ...audit,
                    action: 'seedance_call_price_rejected',
                    target: intent,
                    params: JSON.stringify({ sku, code: error.code }),
                },
            });
        }
        throw error;
    }
}

async function saveModelAmounts(
    context: SimplePricingContext,
    edits: ModelEdit[],
    conversion?: ReturnType<typeof prepareImageConversion>,
) {
    const row = edits[0].row;
    const changed = edits.filter(
        (edit) => !edit.row.public.is_whole_model && !same(edit.target, edit.row.public.retail),
    );
    if (!changed.length) return;
    const required = changed.some((edit) => edit.target === null || !(edit.target > 0));
    if (required) throw new PricingPublishError('pricing_sale_invalid', '无法核实修改后的实际售价。', 400);
    if (row.audioVersion) {
        const version = row.audioVersion;
        const price = changed[0].target!;
        await prisma.$transaction(
            async (tx) => {
                await assertPricingCatalogWritable(tx);
                await saveAudioCallRetail(row.tier.newapi_group, row.route.channel_id, version, price);
                await tx.catalogPrice.create({
                    data: {
                        model_id: row.modelId,
                        tier: row.tier.key,
                        billing_details: {
                            version: 1,
                            mode: 'media',
                            unit: 'cny_per_request',
                            default_price: price,
                            resolution_prices: {},
                        },
                        created_by: context.admin.user?.id ?? null,
                    },
                });
                await persistEdit(tx, changed[0]);
            },
            { timeout: 75_000, maxWait: 5000 },
        );
        return 'rules_persisted';
    }
    if (row.callVersion) {
        await publishSeedanceCall(context, changed[0], row.callVersion);
        return 'rules_persisted';
    }
    if (row.sd) {
        await saveSdSpecialPrices(
            context.admin,
            {
                sku: row.source.name,
                retail: changed[0].target!,
                version: row.sd.version,
                costRevision: row.sd.costRevision,
            },
            { ip: context.ip, userAgent: context.userAgent },
        );
        return;
    }
    if (row.second) {
        await prisma.$transaction(
            async (tx) => {
                await assertPricingCatalogWritable(tx);
                const [updated] = await saveWanRetail(row.tier.newapi_group, [
                    {
                        sku: row.source.name,
                        expected_version: row.second!.version!,
                        price_cny_per_second: changed[0].target!,
                    },
                ]);
                if (
                    !updated.ready ||
                    updated.channel_id !== row.route.channel_id ||
                    updated.price_cny_per_second !== changed[0].target
                )
                    throw new PricingPublishError('pricing_sale_unconfirmed', '无法回读核实秒价。', 503);
                await tx.catalogPrice.create({
                    data: {
                        model_id: row.modelId,
                        tier: row.tier.key,
                        billing_details: {
                            version: 1,
                            mode: 'media',
                            unit: 'cny_per_second',
                            default_price: updated.price_cny_per_second,
                            resolution_prices: {},
                        },
                        created_by: context.admin.user?.id ?? null,
                    },
                });
            },
            { timeout: 75_000, maxWait: 5000 },
        );
        return;
    }
    const base = conversion ?? row.source.base;
    const ratio = row.tier.ratio!;
    if (base?.mode === 'video_token') {
        await saveDirectVideoPrices(
            context,
            row.source.name,
            row.tier.key,
            Object.fromEntries(changed.map((edit) => [edit.row.public.condition, edit.target!])),
            row.source.state,
            ratio,
        );
        return;
    }
    if (base?.mode === 'per_call') {
        if (Number(changed[0].target!.toFixed(4)) !== changed[0].target)
            throw new PricingPublishError('pricing_sale_precision', '按次价格目前支持至人民币四位小数。', 400);
        await saveModel(
            context,
            row.source.name,
            { ...base, price: priceCoefficient(changed[0].target!, ratio) },
            row.source.state,
        );
        return;
    }
    if (base?.mode === 'image_resolution') {
        const targets = new Map(changed.map((edit) => [edit.row.public.condition, edit.target!]));
        await saveModel(
            {
                ...context,
                imagePurchaseOverrides: {
                    tier: row.tier.key,
                    persist: async (tx) => {
                        for (const edit of edits) await persistEdit(tx, edit);
                    },
                    amounts: new Map(
                        edits
                            .filter((edit) => !edit.row.public.is_whole_model)
                            .map((edit) => [edit.row.public.condition, edit.storedPurchase]),
                    ),
                },
            },
            row.source.name,
            conversion ?? {
                ...base,
                cells: base.cells.map((cell) => {
                    const target = targets.get(cell.resolution.toLowerCase());
                    return target === undefined ? cell : { ...cell, price: priceCoefficient(target, ratio) };
                }),
            },
            row.source.state,
        );
        return 'rules_persisted';
    }
    throw new PricingPublishError('pricing_model_unavailable', '当前模型无法独立修改实际售价。');
}

function persistEdit(tx: Prisma.TransactionClient, edit: ModelEdit) {
    const { row } = edit;
    const identity = { model_id: row.modelId, tier: row.tier.key, condition: row.public.condition };
    if (edit.storedPurchase === null && edit.storedRetail === null)
        return tx.platformMediaPricingRule.deleteMany({ where: identity });
    const data = {
        ...row.route,
        unit: row.public.unit,
        purchase_fixed_cny: edit.storedPurchase,
        retail_fixed_cny: edit.storedRetail,
    };
    return tx.platformMediaPricingRule.upsert({
        where: { model_id_tier_condition: identity },
        create: { ...identity, ...data },
        update: data,
    });
}

export async function saveClassifiedPricing(
    context: SimplePricingContext,
    input: ClassifiedEdits,
): Promise<ClassifiedView> {
    const errors: NonNullable<ClassifiedView['errors']> = [];
    // Serialize this editor across Portal replicas; verified legacy publishers retain their own coordinator.
    await prisma.$transaction(
        async (tx) => {
            await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended('platform.classified-prices', 0))`;
            const state = await loadState(context.admin);
            const groupEdits = new Map((input.groups ?? []).map((edit) => [edit.id, edit]));
            const rowEdits = new Map((input.edits ?? []).map((edit) => [edit.id, edit]));
            const matchedRows = new Set<string>();
            const conversions = new Map<string, ReturnType<typeof prepareImageConversion>>();
            const plan = new Map<
                Group,
                { edit: ClassifiedGroupEdit | undefined; rows: ModelEdit[]; markup: number | null }
            >();
            for (const group of state.groups.values()) {
                const edit = groupEdits.get(group.public.id);
                if (edit && edit.expected_state !== group.public.expected_state)
                    throw new PricingPublishError('pricing_stale', '分组价格已变化，请刷新后重试。');
                const markup = edit?.markup_percent === undefined ? group.public.markup_percent : edit.markup_percent;
                if (
                    edit?.markup_percent !== undefined &&
                    (!group.unit || (edit.markup_percent !== null && !group.public.can_edit_markup))
                )
                    throw new PricingPublishError('pricing_group_unavailable', '此分组无法统一修改售价。');
                if (
                    edit &&
                    ((edit.purchase_rate !== undefined && !group.public.can_edit_purchase_rate) ||
                        (edit.retail_rate !== undefined && (group.unit || group.public.sale_rules_managed)))
                )
                    throw new PricingPublishError(
                        'pricing_group_invalid',
                        '按实际金额计费的分组请使用采购价加价。',
                        400,
                    );
                const rows = group.rows.flatMap<ModelEdit>((row) => {
                    const rowEdit = rowEdits.get(row.public.id);
                    if (rowEdit) {
                        if (
                            rowEdit.expected_state !== row.public.expected_state ||
                            (rowEdit.convert_to_image &&
                                !(row.public.pending_image_conversion && row.public.is_whole_model)) ||
                            (rowEdit.purchase !== undefined && !row.public.can_edit_purchase)
                        )
                            throw new PricingPublishError('pricing_stale', '模型价格或渠道已变化，请刷新后重试。');
                        matchedRows.add(row.public.id);
                    }
                    const wholeRow = group.rows.find(
                        (candidate) => candidate.modelId === row.modelId && candidate.public.is_whole_model,
                    );
                    const wholeEdit = wholeRow ? rowEdits.get(wholeRow.public.id) : undefined;
                    if (row.public.pending_image_conversion && !wholeEdit?.convert_to_image) {
                        if (rowEdit)
                            throw new PricingPublishError(
                                'pricing_image_mode',
                                '请先选择要切换为按次计费的图片模型。',
                                400,
                            );
                        return [];
                    }
                    return planRow(
                        row,
                        rowEdit,
                        markup,
                        edit?.markup_percent !== undefined && markup !== null,
                        wholeEdit,
                    );
                });
                if (edit?.markup_percent != null && !rows.length)
                    throw new PricingPublishError('pricing_image_mode', '请先选择要切换为按次计费的图片模型。', 400);
                for (const { row } of rows) {
                    if (row.public.pending_image_conversion && row.public.is_whole_model)
                        conversions.set(row.source.name, prepareImageConversion(rows, row));
                }
                if (edit || rows.some((row) => row.changed)) plan.set(group, { edit, rows, markup });
            }
            if (
                [...groupEdits.keys()].some(
                    (key) => ![...state.groups.values()].some((group) => group.public.id === key),
                ) ||
                matchedRows.size !== rowEdits.size
            )
                throw new PricingPublishError('pricing_stale', '存在无法定位的分组或模型，请刷新后重试。');
            await withPlatformMediaPartnerReprice(
                [...plan.keys()].map((group) => group.tier.key),
                async () => {
                    const verified = (await loadState(context.admin)).groups;
                    for (const group of plan.keys()) {
                        if (verified.get(group.public.id)?.public.expected_state !== group.public.expected_state)
                            throw new PricingPublishError(
                                'pricing_stale',
                                '价格或渠道在发布前发生变化，请刷新后重试。',
                            );
                    }
                    for (const [group, planned] of plan) {
                        const { edit, rows, markup } = planned;
                        if (!group.unit && edit) {
                            try {
                                if (edit.purchase_rate !== undefined)
                                    await savePurchaseRate(context, group.tier.id, edit.purchase_rate);
                                if (edit.retail_rate !== undefined)
                                    await saveTier(context, group.tier.id, edit.retail_rate, group.tier.ratio);
                            } catch (error) {
                                errors.push({
                                    id: edit.id,
                                    message:
                                        error instanceof SimplePricingError || error instanceof SdSpecialRetailError
                                            ? error.message
                                            : pricingPublishErrorResponse(error).body.message,
                                });
                            }
                            continue;
                        }
                        const byModel = new Map<string, ModelEdit[]>();
                        for (const row of rows.filter((item) => item.changed)) {
                            const list = byModel.get(row.row.modelId) ?? [];
                            list.push(row);
                            byModel.set(row.row.modelId, list);
                        }
                        let failed = false;
                        for (const modelEdits of byModel.values()) {
                            try {
                                const result = await saveModelAmounts(
                                    context,
                                    modelEdits,
                                    conversions.get(modelEdits[0].row.source.name),
                                );
                                if (result === 'rules_persisted') continue;
                                await prisma.$transaction(async (writeTx) => {
                                    await assertPricingCatalogWritable(writeTx);
                                    for (const row of modelEdits) await persistEdit(writeTx, row);
                                });
                            } catch (error) {
                                failed = true;
                                for (const row of modelEdits)
                                    errors.push({
                                        id: row.row.public.id,
                                        message:
                                            error instanceof SimplePricingError || error instanceof SdSpecialRetailError
                                                ? error.message
                                                : pricingPublishErrorResponse(error).body.message,
                                    });
                            }
                        }
                        if (edit?.markup_percent !== undefined && group.unit) {
                            if (failed) {
                                errors.push({
                                    id: edit.id,
                                    message: '部分模型未能发布；分组加价规则尚未保存，请核对失败项。',
                                });
                            } else if (markup === null) {
                                await prisma.platformMediaPricingGroupRule.deleteMany({
                                    where: { tier: group.tier.key, unit: group.unit },
                                });
                            } else {
                                const identity = { tier: group.tier.key, unit: group.unit };
                                await prisma.platformMediaPricingGroupRule.upsert({
                                    where: { tier_unit: identity },
                                    create: { ...identity, markup_percent: markup },
                                    update: { markup_percent: markup },
                                });
                            }
                        }
                    }
                },
            );
        },
        { timeout: 180_000, maxWait: 5_000 },
    );
    const result = await loadClassifiedPricing(context.admin);
    return { ...result, ...(errors.length ? { errors } : {}) };
}
