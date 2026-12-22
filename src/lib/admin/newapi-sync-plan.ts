import 'server-only';
import {
    AIGAS_SEEDANCE_CALL_GROUP,
    isAigasSeedanceCallModel,
    isolatedSeedanceCallChannel,
} from '@/lib/aigas-seedance-call';
import { generateChannelGroupKey } from '@/lib/channel-group-key';
import { inferVendor, isImageModel, toDisplayName } from '@/lib/newapi/import-catalog';
import { readSyncPrice } from '@/lib/newapi/catalog-sync-prices';
import { syncModelModality } from '@/lib/newapi/catalog-sync-advanced';
import type { ChannelGroupBillingUnit, NullableChannelGroupBillingUnit } from '@/lib/channel-group-billing-unit';
import {
    parseCatalogBillingDetails,
    catalogRequestMultiplierLines,
    catalogDetailLines,
    catalogScheduledDiscountLines,
    type CatalogBillingDetails,
} from '@/lib/models/catalog-pricing-details';
import { tieredPricingConditionLabel } from '@/lib/models/tiered-pricing-details';
import {
    ChannelGroupTopology,
    ChannelGroupTopologyError,
    type ChannelGroupTopologyIssue,
    type TopologyGroup,
    type UpstreamMapLike,
} from '@/lib/channel-group-topology';
import type { NewApiSyncItem, NewApiSyncSummary } from './newapi-sync-types';
import type { NewApiSyncSource } from './newapi-sync-source';

export interface SyncGroup extends TopologyGroup {
    id: string;
    display_name: string;
    updated_at: string;
    billing_unit: NullableChannelGroupBillingUnit;
}
export interface SyncPrice {
    id: string;
    model_id: string;
    tier: string;
    effective_from: string;
    input_cny_per_1m: number | null;
    output_cny_per_1m: number | null;
    per_image_cny: number | null;
    cost_cny_per_1m: number | null;
    billing_details?: CatalogBillingDetails | null;
}
export type PriceValues = Pick<
    SyncPrice,
    'input_cny_per_1m' | 'output_cny_per_1m' | 'per_image_cny' | 'billing_details'
>;
export interface SyncModel {
    id: string;
    slug: string;
    display_name: string;
    vendor: string;
    modality: string;
    enabled: boolean;
    archived: boolean;
    sort_order: number;
    upstream_map: UpstreamMapLike;
    pending_upstream_map: UpstreamMapLike;
    pricing_draft: boolean;
    updated_at: string;
}
export interface SyncState {
    groups: SyncGroup[];
    models: SyncModel[];
    prices: SyncPrice[];
}
export interface GroupChange {
    item: NewApiSyncItem;
    current: SyncGroup | null;
    next: SyncGroup;
}
export interface ModelChange {
    item: NewApiSyncItem;
    current: SyncModel | null;
    next: SyncModel;
}
export interface PriceChange {
    item: NewApiSyncItem;
    slug: string;
    tier: string;
    current: SyncPrice | null;
    next: PriceValues;
    mapping: UpstreamMapLike[string];
}
export interface SyncPlan {
    items: NewApiSyncItem[];
    warnings: string[];
    summary: NewApiSyncSummary;
    /** Set when the aligned catalog would be inconsistent; nothing can be applied. */
    blocked: string | null;
    unchanged: { groups: number; models: number; prices: number };
    groups: GroupChange[];
    models: ModelChange[];
    prices: PriceChange[];
}

export function canonicalSync(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalSync).join(',')}]`;
    if (value && typeof value === 'object')
        return `{${Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, item]) => `${JSON.stringify(key)}:${canonicalSync(item)}`)
            .join(',')}}`;
    return JSON.stringify(value) ?? 'null';
}
const equal = (a: unknown, b: unknown) => canonicalSync(a) === canonicalSync(b);
const operationId = (kind: string, ...values: string[]) => `${kind}:${values.map(encodeURIComponent).join(':')}`;
const mapLines = (map: UpstreamMapLike, groups: ReadonlyMap<string, SyncGroup>) =>
    Object.entries(map)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(
            ([tier, entry]) =>
                `${groups.get(tier)?.newapi_group ?? tier} · #${entry.channel_id} · ${entry.upstream_model}`,
        );
const priceLines = (price: PriceValues | null): string[] => {
    if (price?.billing_details) {
        const details = price.billing_details;
        if (details.mode !== 'tiered_token') return catalogDetailLines(details);
        return [
            ...details.tiers.flatMap((tier) => [
                tieredPricingConditionLabel(tier),
                ...Object.entries(tier.rates).flatMap(([key, value]) =>
                    value === null
                        ? []
                        : [
                              `${({ input: '输入', output: '输出', cache_read: '缓存读取', cache_write: '缓存写入', cache_write_1h: '缓存写入 1 小时', cache_write_12h: '缓存写入 12 小时', audio_input: '音频输入' } as Record<string, string>)[key]} ¥${value} / 百万 token`,
                          ],
                ),
            ]),
            ...(details.scheduled_discount ? catalogScheduledDiscountLines(details.scheduled_discount) : []),
            ...catalogRequestMultiplierLines(details),
        ];
    }
    return !price
        ? ['未设置目录价格']
        : price.per_image_cny !== null
          ? [`¥${price.per_image_cny} / 张`]
          : [
                `输入 ¥${price.input_cny_per_1m ?? '未设置'} / 百万 token`,
                `输出 ¥${price.output_cny_per_1m ?? '未设置'} / 百万 token`,
            ];
};
const valueOf = (price: PriceValues): PriceValues => ({
    input_cny_per_1m: price.input_cny_per_1m,
    output_cny_per_1m: price.output_cny_per_1m,
    per_image_cny: price.per_image_cny,
    ...(price.billing_details ? { billing_details: price.billing_details } : {}),
});
export function currentSyncPrice(state: SyncState, modelId: string, tier: string, now: number): SyncPrice | null {
    return (
        state.prices
            .filter(
                (price) => price.model_id === modelId && price.tier === tier && Date.parse(price.effective_from) <= now,
            )
            .sort((a, b) => b.effective_from.localeCompare(a.effective_from) || b.id.localeCompare(a.id))[0] ?? null
    );
}
export const PROTECTED_SKU = /^gpt-image-2-(1k|2k|4k)$/;
/** A catalog price that can actually be charged using the configured group unit. */
export function validSyncPrice(value: PriceValues | null, billingUnit: NullableChannelGroupBillingUnit): boolean {
    if (!billingUnit) return false;
    if (value?.billing_details) {
        try {
            const details = parseCatalogBillingDetails(value.billing_details);
            const units: Record<ChannelGroupBillingUnit, string> = {
                token: 'cny_per_million_tokens',
                image: 'cny_per_image',
                second: 'cny_per_second',
                call: 'cny_per_request',
            };
            return (
                details?.unit === units[billingUnit] ||
                (billingUnit === 'call' && details?.unit === 'cny_per_image') ||
                (billingUnit === 'image' && details?.unit === 'cny_per_request')
            );
        } catch {
            return false;
        }
    }
    const ok = (amount: number | null) => amount !== null && Number.isFinite(amount) && amount >= 0;
    return (
        !!value &&
        (billingUnit === 'token'
            ? value.per_image_cny === null && ok(value.input_cny_per_1m) && ok(value.output_cny_per_1m)
            : ok(value.per_image_cny) && value.input_cny_per_1m === null && value.output_cny_per_1m === null)
    );
}
function groupRatioNames(raw: unknown): Set<string> {
    let parsed = raw;
    if (typeof raw === 'string') {
        try {
            parsed = JSON.parse(raw);
        } catch {
            return new Set();
        }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Set();
    return new Set(
        Object.entries(parsed)
            .filter(([, value]) => typeof value === 'number' && Number.isFinite(value) && value >= 0)
            .map(([name]) => name),
    );
}
function topologyMessage(issues: ChannelGroupTopologyIssue[]): string {
    const lines = issues.map((issue) => {
        switch (issue.code) {
            case 'no_enabled_groups':
                return '同步后没有任何启用的档次';
            case 'invalid_default_count':
                return '同步后需要恰好一个启用的默认档次';
            case 'duplicate_newapi_group':
                return `new-api 分组「${issue.newapi_group}」对应多个启用档次（${issue.tiers.join('、')}）`;
            case 'duplicate_channel_owner':
                return `渠道 #${issue.channel_id} 同时登记在多个启用档次（${issue.tiers.join('、')}）`;
            case 'tier_has_no_channels':
                return `档次「${issue.tier}」没有渠道`;
            case 'unknown_tier':
                return `模型引用了未启用的档次「${issue.tier}」`;
            case 'channel_not_owned_by_tier':
                return `渠道 #${issue.channel_id} 不属于档次「${issue.tier}」`;
            default:
                return '档次配置不完整';
        }
    });
    return `${[...new Set(lines)].join('；')}。请先在 new-api 或渠道分组中核对后重新同步。`;
}
function listed(items: string[]): string {
    const shown = items.slice(0, 10).join('、');
    return items.length > 10 ? `${shown} 等 ${items.length} 项` : shown;
}
function item(
    kind: NewApiSyncItem['kind'],
    key: string,
    title: string,
    change: NewApiSyncItem['change'],
    before: string[],
    after: string[],
    groupDescription?: string,
): NewApiSyncItem {
    return { id: operationId(kind, key), kind, change, title, before, after, group_description: groupDescription };
}

type PriceStatus =
    | { ok: true; current: SyncPrice | null; next: PriceValues | null; pluginSecondVideo?: boolean }
    | { ok: false; issue: 'protected' | 'scheduled' | 'unsupported' | 'missing'; reason: string };

/**
 * Align the Portal catalog with new-api: new-api channels decide which models each tier sells,
 * new-api prices decide the catalog price. Deterministic, no writes and no network.
 * Models are never deleted; purchase rates, display names and price history are preserved.
 */
export function buildNewApiSyncPlan(state: SyncState, source: NewApiSyncSource, now: number): SyncPlan {
    const plan: SyncPlan = {
        items: [],
        warnings: [],
        summary: {
            groups_created: 0,
            groups_updated: 0,
            models_published: 0,
            models_pending: 0,
            models_unpublished: 0,
            models_updated: 0,
            prices_updated: 0,
        },
        blocked: null,
        unchanged: { groups: 0, models: 0, prices: 0 },
        groups: [],
        models: [],
        prices: [],
    };
    const channelById = new Map(source.channels.map((channel) => [channel.id, channel]));
    const groupsByName = new Map<string, SyncGroup[]>();
    for (const group of state.groups)
        groupsByName.set(group.newapi_group, [...(groupsByName.get(group.newapi_group) ?? []), group]);
    const usable = (name: string) => Object.hasOwn(source.groups, name);
    const mirrored = state.groups.length > 0 && state.groups.every((group) => !!group.upstream_synced_at);
    const ratioNames = groupRatioNames(source.prices.groupRatio);

    // 1. Each active channel belongs to exactly one tier: its existing owner if still valid, else its only group.
    const assigned = new Map<string, number[]>();
    const ambiguous: string[] = [];
    for (const channel of source.channels.filter((row) => row.status === 1)) {
        const names = [...new Set(channel.groups.filter((name) => usable(name) || groupsByName.has(name)))];
        const owners = state.groups.filter((group) => group.enabled && group.newapi_channel_ids.includes(channel.id));
        let name: string | undefined;
        if (owners.length === 1 && names.includes(owners[0].newapi_group)) name = owners[0].newapi_group;
        else if (names.length === 1) name = names[0];
        else if (names.length > 1) ambiguous.push(`#${channel.id}「${channel.name}」（${names.join('、')}）`);
        if (name) assigned.set(name, [...(assigned.get(name) ?? []), channel.id]);
    }
    if (ambiguous.length)
        plan.warnings.push(
            `${ambiguous.length} 个渠道同时属于多个分组，无法判断归属，本次不登记：${listed(ambiguous)}`,
        );

    // 2. Discover new-api groups as disabled candidates. An admin must assign a billing unit
    // and explicitly enable a group before it can publish models or prices.
    const channelLines = (ids: number[]) =>
        ids.length ? ids.map((id) => `#${id} ${channelById.get(id)?.name ?? '（new-api 中已不存在）'}`) : ['没有渠道'];
    const groupStatus = (enabled: boolean) => (enabled ? '状态：已启用' : '状态：停用');
    const usedKeys = new Set(state.groups.map((group) => group.key));
    let level = Math.max(0, ...state.groups.map((group) => group.tier_level)) + 1;
    const nextGroups: SyncGroup[] = [];
    for (const name of [...new Set([...Object.keys(source.groups), ...groupsByName.keys()])].sort()) {
        const matches = groupsByName.get(name) ?? [];
        // Verified mirrors already follow full channel membership and user selectability.
        // Catalog/price synchronization must never overwrite that registry with active-channel guesses.
        if (mirrored) {
            nextGroups.push(...matches);
            plan.unchanged.groups += matches.length;
            continue;
        }
        if (matches.length > 1) {
            plan.warnings.push(`new-api 分组「${name}」对应多个 Portal 档次，请先核对归属；本次不修改这些档次。`);
            nextGroups.push(...matches);
            continue;
        }
        const current = matches[0] ?? null;
        const ids = (assigned.get(name) ?? []).sort((a, b) => a - b);
        if (!current) {
            if (!ids.length) continue;
            if (!ratioNames.has(name)) {
                plan.warnings.push(
                    `new-api 分组「${source.groups[name] ?? name}」没有设置分组倍率，暂不建档次；设置倍率后重新同步即可。`,
                );
                continue;
            }
            const key = generateChannelGroupKey(name, usedKeys);
            usedKeys.add(key);
            const next: SyncGroup = {
                id: '',
                key,
                display_name: source.groups[name],
                newapi_group: name,
                newapi_channel_ids: ids,
                enabled: false,
                is_default: false,
                billing_unit: name === AIGAS_SEEDANCE_CALL_GROUP ? 'call' : null,
                tier_level: level++,
                updated_at: '',
            };
            const row = item(
                'group',
                key,
                name,
                'create',
                ['尚无档次'],
                [...channelLines(ids), groupStatus(false)],
                next.display_name,
            );
            plan.groups.push({ item: row, current, next });
            plan.items.push(row);
            plan.summary.groups_created++;
            nextGroups.push(next);
            continue;
        }
        if (current.enabled && ids.length && !usable(name))
            plan.warnings.push(`new-api 分组「${name}」已不在用户可选分组中，但仍按渠道同步，请确认是否继续售卖。`);
        let enabled = current.enabled;
        if (!ids.length) {
            if (current.enabled && current.is_default) {
                plan.blocked ??= `默认分组「${name}」在 new-api 已没有可用渠道，请先在 new-api 恢复渠道，或在渠道分组中更换默认档次。`;
                nextGroups.push(current);
                continue;
            }
            enabled = false;
        }
        const next: SyncGroup = { ...current, newapi_channel_ids: ids, enabled };
        nextGroups.push(next);
        if (equal(current.newapi_channel_ids, ids) && enabled === current.enabled) {
            plan.unchanged.groups++;
            continue;
        }
        const row = item(
            'group',
            current.key,
            name,
            'update',
            [...channelLines(current.newapi_channel_ids), groupStatus(current.enabled)],
            [...channelLines(ids), groupStatus(enabled)],
            current.display_name,
        );
        plan.groups.push({ item: row, current, next });
        plan.items.push(row);
        plan.summary.groups_updated++;
    }
    const enabledGroups = nextGroups
        .filter((group) => group.enabled)
        .sort((a, b) => a.tier_level - b.tier_level || a.key.localeCompare(b.key));
    const byKey = new Map(nextGroups.map((group) => [group.key, group]));
    let topology: ChannelGroupTopology | null = null;
    try {
        topology = new ChannelGroupTopology('', enabledGroups);
    } catch (error) {
        if (!(error instanceof ChannelGroupTopologyError)) throw error;
        plan.blocked ??= topologyMessage(error.issues);
    }
    const owners = new Map<number, string[]>();
    for (const group of enabledGroups)
        for (const id of group.newapi_channel_ids) owners.set(id, [...(owners.get(id) ?? []), group.key]);
    const sellable = (tier: string, entry: UpstreamMapLike[string]) => {
        const channel = channelById.get(entry.channel_id);
        const owner = owners.get(entry.channel_id);
        return (
            byKey.get(tier)?.enabled === true &&
            (mirrored
                ? byKey.get(tier)!.newapi_channel_ids.includes(entry.channel_id)
                : owner?.length === 1 && owner[0] === tier) &&
            channel?.status === 1 &&
            (!mirrored || channel.groups.includes(byKey.get(tier)!.newapi_group)) &&
            channel.models.includes(entry.upstream_model)
        );
    };
    const supportingChannel = (group: SyncGroup, upstream: string) =>
        group.newapi_channel_ids.find((id) => sellable(group.key, { channel_id: id, upstream_model: upstream }));

    // 3. Models: sold while any tier sells them, published once a tier also has a valid price.
    const callChannel = isolatedSeedanceCallChannel(source.channels);
    const priceStatus = (model: SyncModel, tier: string, mapping: UpstreamMapLike[string]): PriceStatus => {
        const group = byKey.get(tier)!;
        const { channel_id: channelId, upstream_model: upstream } = mapping;
        if (
            isAigasSeedanceCallModel(model.slug) ||
            isAigasSeedanceCallModel(upstream) ||
            group.newapi_group === AIGAS_SEEDANCE_CALL_GROUP
        ) {
            if (
                model.slug !== upstream ||
                !isAigasSeedanceCallModel(upstream) ||
                group.newapi_group !== AIGAS_SEEDANCE_CALL_GROUP ||
                group.billing_unit !== 'call' ||
                callChannel?.id !== channelId ||
                group.newapi_channel_ids.length !== 1
            )
                return { ok: false, issue: 'unsupported', reason: '按次视频需独立渠道、固定分组与同名映射' };
        }
        const current = model.id ? currentSyncPrice(state, model.id, tier, now) : null;
        if (PROTECTED_SKU.test(model.slug))
            return current && validSyncPrice(current, group.billing_unit)
                ? { ok: true, current, next: null }
                : { ok: false, issue: 'protected', reason: '' };
        const routedChannel = channelById.get(channelId);
        const pluginOnly =
            routedChannel &&
            typeof routedChannel.taskPluginKey === 'string' &&
            routedChannel.groups.includes(group.newapi_group) &&
            !source.channels.some(
                (channel) =>
                    channel.id !== channelId &&
                    channel.status === 1 &&
                    channel.groups.includes(group.newapi_group) &&
                    channel.models.includes(upstream),
            );
        const live = readSyncPrice(
            source.prices,
            upstream,
            group.newapi_group,
            pluginOnly ? routedChannel.taskPluginKey : undefined,
            group.billing_unit,
        );
        if (!live.price) return { ok: false, issue: 'missing', reason: live.reason ?? '价格不完整' };
        if (!validSyncPrice(live.price, group.billing_unit)) return { ok: false, issue: 'unsupported', reason: '' };
        const pluginSecondVideo = pluginOnly && live.basis === 'second';
        if (current && equal(valueOf(current), valueOf(live.price)))
            return { ok: true, current, next: null, pluginSecondVideo };
        if (
            state.prices.some(
                (row) => row.model_id === model.id && row.tier === tier && Date.parse(row.effective_from) > now,
            )
        )
            return { ok: false, issue: 'scheduled', reason: '' };
        return { ok: true, current, next: live.price, pluginSecondVideo };
    };
    const issues = {
        missing: [] as string[],
        unsupported: [] as string[],
        scheduled: [] as string[],
        protected: [] as string[],
    };
    const priceChanges: PriceChange[] = [];
    const modelStatus = (enabled: boolean) => (enabled ? '状态：已上架' : '状态：未上架');
    const existingBySlug = new Map(state.models.map((model) => [model.slug, model]));
    const slugs = new Set(state.models.map((model) => model.slug));
    // A pending or published upstream name belongs to a single catalog entry per tier.
    const claimed = new Set(
        state.models.flatMap((model) =>
            Object.entries({ ...model.pending_upstream_map, ...model.upstream_map }).map(
                ([tier, entry]) => `${tier}\u0000${entry.upstream_model}`,
            ),
        ),
    );
    for (const group of enabledGroups)
        for (const id of group.newapi_channel_ids)
            for (const slug of channelById.get(id)?.models ?? [])
                if (!claimed.has(`${group.key}\u0000${slug}`)) slugs.add(slug);
    let sort = Math.max(0, ...state.models.map((model) => model.sort_order));
    const finalModels: SyncModel[] = [];
    for (const slug of [...slugs].sort()) {
        const current = existingBySlug.get(slug) ?? null;
        const base: SyncModel = current ?? {
            id: '',
            slug,
            display_name: toDisplayName(slug),
            vendor: inferVendor(slug),
            modality: syncModelModality(source.prices, slug, isImageModel(slug) ? 'image' : 'chat'),
            enabled: false,
            archived: false,
            sort_order: 0,
            upstream_map: {},
            pending_upstream_map: {},
            pricing_draft: false,
            updated_at: '',
        };
        const map: UpstreamMapLike = {};
        for (const [tier, entry] of Object.entries(base.upstream_map)) {
            const group = byKey.get(tier);
            if (!group?.enabled) continue;
            if (sellable(tier, entry)) map[tier] = entry;
            else {
                const replacement = supportingChannel(group, entry.upstream_model);
                if (replacement !== undefined) map[tier] = { ...entry, channel_id: replacement };
                // Keep a still-owned reference so metering keeps resolving the tier; drop anything invalid.
                else if (group.newapi_channel_ids.includes(entry.channel_id)) map[tier] = entry;
            }
        }
        const statuses = new Map<string, PriceStatus>();
        for (const [tier, entry] of Object.entries(map))
            if (sellable(tier, entry)) statuses.set(tier, priceStatus(base, tier, entry));
        const pending: UpstreamMapLike = {};
        for (const [tier, entry] of Object.entries(base.pending_upstream_map)) {
            const group = byKey.get(tier);
            if (!group?.enabled || Object.hasOwn(map, tier)) continue;
            const channelId = sellable(tier, entry) ? entry.channel_id : supportingChannel(group, entry.upstream_model);
            if (channelId === undefined) continue;
            const candidate = { ...entry, channel_id: channelId };
            const status = priceStatus(base, tier, candidate);
            statuses.set(tier, status);
            if (status.ok && !(base.pricing_draft && base.archived)) map[tier] = candidate;
            else pending[tier] = candidate;
        }
        for (const group of enabledGroups) {
            if (
                Object.hasOwn(map, group.key) ||
                Object.hasOwn(pending, group.key) ||
                claimed.has(`${group.key}\u0000${slug}`)
            )
                continue;
            const channelId = supportingChannel(group, slug);
            if (channelId === undefined) continue;
            const entry = { channel_id: channelId, upstream_model: slug };
            const status = priceStatus(base, group.key, entry);
            statuses.set(group.key, status);
            if (status.ok && !(base.pricing_draft && base.archived)) map[group.key] = entry;
            else if (!base.archived && !status.ok && status.issue !== 'protected' && status.issue !== 'scheduled')
                pending[group.key] = entry;
        }
        const selling = Object.entries(map).filter(([tier, entry]) => sellable(tier, entry));
        const enabled =
            selling.length > 0 &&
            (current?.enabled === true || selling.some(([tier]) => statuses.get(tier)?.ok === true));
        for (const [tier, status] of statuses) {
            if (status.ok) continue;
            const label = `${base.display_name} · ${byKey.get(tier)!.display_name}`;
            issues[status.issue].push(status.issue === 'missing' ? `${label}（${status.reason}）` : label);
        }
        if (!current && !enabled && !Object.keys(pending).length) continue;
        // A published model lists only the tiers that actually sell it.
        if (enabled) for (const [tier, entry] of Object.entries(map)) if (!sellable(tier, entry)) delete map[tier];
        const pluginSecondVideo =
            (!current || base.pricing_draft) &&
            selling.some(([tier]) => {
                const status = statuses.get(tier);
                return status?.ok && status.pluginSecondVideo;
            });
        const next: SyncModel = {
            ...base,
            modality: pluginSecondVideo ? 'video' : base.modality,
            upstream_map: map,
            pending_upstream_map: pending,
            pricing_draft: !enabled && (!current || base.pricing_draft),
            enabled,
            // Republishing a retired model must restore it to the management list.
            // An already-enabled model keeps any deliberate management-only archive.
            archived: enabled && !base.enabled ? false : base.archived,
            sort_order: current ? base.sort_order : ++sort,
        };
        finalModels.push(next);
        for (const [tier] of selling) {
            const status = statuses.get(tier);
            if (!status?.ok || !Object.hasOwn(map, tier)) continue;
            if (!status.next) {
                plan.unchanged.prices++;
                continue;
            }
            const group = byKey.get(tier)!;
            const row = item(
                'price',
                `${slug}\u0000${tier}`,
                `${next.display_name} · ${group.newapi_group}`,
                status.current ? 'update' : 'create',
                priceLines(status.current),
                priceLines(status.next),
                group.display_name === group.newapi_group ? undefined : group.display_name,
            );
            priceChanges.push({
                item: row,
                slug,
                tier,
                current: status.current,
                next: status.next,
                mapping: map[tier],
            });
        }
        const lines = (value: UpstreamMapLike) =>
            Object.keys(value).length ? mapLines(value, byKey) : ['没有渠道映射'];
        const pendingChanged = !equal(current?.pending_upstream_map ?? {}, pending);
        const change: NewApiSyncItem['change'] | null = !current
            ? enabled
                ? 'create'
                : 'pending'
            : enabled !== current.enabled
              ? enabled
                  ? 'publish'
                  : 'unpublish'
              : equal(current.upstream_map, map) && !pendingChanged && current.modality === next.modality
                ? null
                : 'update';
        if (!change) {
            plan.unchanged.models++;
            continue;
        }
        const pendingLines = (value: UpstreamMapLike) => mapLines(value, byKey).map((line) => `待定价：${line}`);
        const after = [...lines(map), ...pendingLines(pending), modelStatus(enabled)];
        if (current?.archived && !next.archived) after.push('取消归档，恢复模型管理列表显示');
        if (change === 'unpublish') after.push('new-api 已没有启用渠道提供该模型');
        const row = item(
            'model',
            slug,
            next.display_name,
            change,
            current
                ? [
                      ...lines(current.upstream_map),
                      ...pendingLines(current.pending_upstream_map),
                      modelStatus(current.enabled),
                  ]
                : ['尚无目录模型'],
            after,
        );
        plan.models.push({ item: row, current, next });
        plan.items.push(row);
        if (change === 'create' || change === 'publish') plan.summary.models_published++;
        else if (change === 'pending') plan.summary.models_pending++;
        else if (change === 'unpublish') plan.summary.models_unpublished++;
        else plan.summary.models_updated++;
    }
    for (const change of priceChanges) {
        plan.prices.push(change);
        plan.items.push(change.item);
        plan.summary.prices_updated++;
    }
    if (topology)
        for (const model of finalModels)
            if (model.enabled) {
                const problems = topology.validateUpstreamMap(model.upstream_map);
                if (problems.length) plan.blocked ??= `模型「${model.display_name}」：${topologyMessage(problems)}`;
            }
    const price = (kind: keyof typeof issues, text: string) => {
        if (issues[kind].length) plan.warnings.push(`${issues[kind].length} ${text}${listed(issues[kind])}`);
    };
    price('missing', '项未读取到 new-api 价格，待定价或未更新价格：');
    price('unsupported', '项的 new-api 计费方式无法用目录价格表达（按次/按 token 不匹配），请到定价页核对：');
    price('scheduled', '项已有未来生效价格，本次不覆盖：');
    price('protected', '项为固定图片规格，价格需在定价页单独核对，不从通用上游价格覆盖：');
    return plan;
}
