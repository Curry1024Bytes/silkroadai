import 'server-only';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getChannelStrict, NewApiError, updateChannelStrict } from '@/lib/newapi/client';

/** The subset of a Portal catalog model needed for channel publishing. */
export interface ModelPublishModel {
    id?: string;
    slug: string;
    enabled: boolean;
    upstream_map: unknown;
}

/** The active Portal tier/channel topology. */
export interface ModelPublishGroup {
    key: string;
    enabled: boolean;
    newapi_channel_ids: number[];
    newapi_group: string;
    is_default: boolean;
    upstream_synced_at?: Date | string | null;
}

/** A full new-api channel object. Unknown fields are retained on output. */
export interface ModelPublishChannel {
    id: number;
    name?: string | null;
    models?: unknown;
    model_mapping?: unknown;
    [key: string]: unknown;
}

export type ModelPublishIssue =
    | { code: 'no_active_groups' }
    | { code: 'missing_channel'; channel_id: number; model: string; tier: string }
    | { code: 'unknown_tier'; tier: string; model: string }
    | { code: 'channel_not_owned_by_tier'; channel_id: number; tier: string; model: string }
    | { code: 'missing_upstream_map'; model: string }
    | { code: 'invalid_upstream_map'; model: string; tier?: string }
    | { code: 'tier_has_no_channels'; tier: string }
    | { code: 'invalid_default_count'; count: number }
    | { code: 'duplicate_newapi_group'; newapi_group: string; tiers: string[] }
    | { code: 'duplicate_channel_owner'; channel_id: number; tiers: string[] }
    | { code: 'invalid_newapi_group'; tier: string }
    | { code: 'invalid_channel_models'; channel_id: number }
    | { code: 'invalid_channel_mapping'; channel_id: number }
    | { code: 'mapping_conflict'; channel_id: number; model: string; current: string; expected: string };

export type ModelPublishSelection = { channel_id: number; slug: string };

export type ModelPublishDecision = {
    slug: string;
    from: string | null;
    to: string;
} & (
    | { status: 'eligible'; reason: 'new_model' }
    | { status: 'unnecessary'; reason: 'same_mapping' | 'same_name' | 'existing_channel_mapping' }
    | {
          status: 'blocked';
          reason: 'mapping_conflict' | 'unverified_upstream' | 'would_replace_direct_route' | 'channel_group_mismatch';
      }
);

type ModelPublishChannelPlan = { id: number; name: string | null; changes: ModelPublishDecision[] };

export interface ModelPublishPlan {
    blocked: boolean;
    issues: ModelPublishIssue[];
    channels: ModelPublishChannelPlan[];
}

export class ModelPublishError extends Error {
    constructor(
        public code: string,
        message: string,
        public status = 409,
    ) {
        super(message);
        this.name = 'ModelPublishError';
    }
}

export interface ModelPublishInput {
    models: ModelPublishModel[];
    groups: ModelPublishGroup[];
    channels: ModelPublishChannel[];
}

function parseList(value: unknown): string[] {
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
    return typeof value === 'string' && value ? value.split(',') : [];
}

function parseMapping(value: unknown): Record<string, string> {
    let parsed: unknown = value;
    if (typeof value === 'string') {
        if (!value.trim()) return {};
        try {
            parsed = JSON.parse(value);
        } catch {
            return {};
        }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = Object.create(null);
    for (const [key, item] of Object.entries(parsed)) if (typeof item === 'string' && key.trim()) out[key] = item;
    return out;
}

function isStringMapping(value: unknown): value is Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    return Object.entries(value).every(
        ([key, item]) => key.trim().length > 0 && typeof item === 'string' && item.trim().length > 0,
    );
}

function validMapping(value: unknown): boolean {
    if (value === null || value === '') return true;
    if (typeof value !== 'string') return isStringMapping(value);
    if (!value.trim()) return false;
    try {
        const parsed = JSON.parse(value);
        return isStringMapping(parsed);
    } catch {
        return false;
    }
}

function validModels(value: unknown): boolean {
    if (typeof value === 'string') return value === '' || value.split(',').every((item) => item.trim().length > 0);
    return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim().length > 0);
}

function hasEffectiveChannels(group: ModelPublishGroup): boolean {
    return (
        Array.isArray(group.newapi_channel_ids) &&
        group.newapi_channel_ids.length > 0 &&
        group.newapi_channel_ids.every((id) => Number.isSafeInteger(id) && id > 0)
    );
}

function modelsValue(value: unknown, models: string[]): unknown {
    if (Array.isArray(value)) return models;
    return typeof value === 'string' || value === null || value === undefined ? models.join(',') : models;
}

function mappingValue(value: unknown, mapping: Record<string, string>): unknown {
    return typeof value === 'string' || value === null || value === undefined ? JSON.stringify(mapping) : mapping;
}

function isModelVariant(name: string, base: string): boolean {
    return name.startsWith(base + '@') || name.startsWith(base + '-');
}

function resolveConfiguredUpstream(
    slug: string,
    mapping: Record<string, string>,
    mappedNames: string[],
): string | null {
    const visited = new Set<string>();
    let current = slug;
    while (!visited.has(current)) {
        visited.add(current);
        const target = mapping[current];
        if (target === current) return current;
        // new-api can fall back to the base name of a reasoning variant.
        // That behavior depends on its live settings, so require direct evidence.
        if (!target) return mappedNames.some((base) => isModelVariant(current, base)) ? null : current;
        current = target;
    }
    return null;
}

/** Compare each Portal route with the live channel configuration without writing. */
export function buildModelPublishPlan(input: ModelPublishInput): ModelPublishPlan {
    const channelsById = new Map(input.channels.map((channel) => [channel.id, channel]));
    const groupsByKey = new Map(input.groups.filter((group) => group.enabled).map((group) => [group.key, group]));
    const issues: ModelPublishIssue[] = [];
    const targets = new Map<number, Map<string, { upstream: string; groups: Set<string> }>>();

    // A complete Portal topology is required before publishing any channel.
    if (groupsByKey.size === 0) issues.push({ code: 'no_active_groups' });
    const defaults = [...groupsByKey.values()].filter((group) => group.is_default);
    if (defaults.length !== 1) issues.push({ code: 'invalid_default_count', count: defaults.length });
    const groupsByNewApiName = new Map<string, string[]>();
    for (const group of groupsByKey.values()) {
        if (!group.newapi_group.trim()) {
            issues.push({ code: 'invalid_newapi_group', tier: group.key });
            continue;
        }
        groupsByNewApiName.set(group.newapi_group, [...(groupsByNewApiName.get(group.newapi_group) ?? []), group.key]);
    }
    for (const [newapiGroup, tiers] of groupsByNewApiName) {
        const uniqueTiers = [...new Set(tiers)];
        if (uniqueTiers.length > 1)
            issues.push({ code: 'duplicate_newapi_group', newapi_group: newapiGroup, tiers: uniqueTiers });
    }
    const channelsByTier = new Map<number, string[]>();
    for (const group of groupsByKey.values()) {
        if (!Array.isArray(group.newapi_channel_ids)) continue;
        for (const channelId of new Set(group.newapi_channel_ids)) {
            if (!Number.isSafeInteger(channelId) || channelId <= 0) continue;
            channelsByTier.set(channelId, [...(channelsByTier.get(channelId) ?? []), group.key]);
        }
    }
    for (const [channelId, tiers] of channelsByTier) {
        const uniqueTiers = [...new Set(tiers)];
        if (uniqueTiers.length > 1) {
            const verifiedMirror = uniqueTiers.every((tier) => Boolean(groupsByKey.get(tier)?.upstream_synced_at));
            if (!verifiedMirror)
                issues.push({ code: 'duplicate_channel_owner', channel_id: channelId, tiers: uniqueTiers });
        }
    }
    for (const group of groupsByKey.values()) {
        if (!hasEffectiveChannels(group)) {
            issues.push({ code: 'tier_has_no_channels', tier: group.key });
        }
    }

    for (const model of input.models) {
        if (!model.enabled) continue;
        if (
            !model.slug ||
            model.slug.trim() !== model.slug ||
            model.slug.includes(',') ||
            !model.upstream_map ||
            typeof model.upstream_map !== 'object' ||
            Array.isArray(model.upstream_map)
        ) {
            issues.push({ code: 'invalid_upstream_map', model: model.slug });
            continue;
        }
        const entries = Object.entries(model.upstream_map);
        if (entries.length === 0) {
            issues.push({ code: 'missing_upstream_map', model: model.slug });
            continue;
        }
        for (const [tier, rawEntry] of entries) {
            if (
                !rawEntry ||
                typeof rawEntry !== 'object' ||
                Array.isArray(rawEntry) ||
                !Number.isSafeInteger((rawEntry as Record<string, unknown>).channel_id) ||
                ((rawEntry as Record<string, unknown>).channel_id as number) <= 0 ||
                typeof (rawEntry as Record<string, unknown>).upstream_model !== 'string' ||
                !(rawEntry as Record<string, unknown>).upstream_model ||
                !((rawEntry as Record<string, unknown>).upstream_model as string).trim()
            ) {
                issues.push({ code: 'invalid_upstream_map', model: model.slug, tier });
                continue;
            }
            const entry = rawEntry as { channel_id: number; upstream_model: string };
            const group = groupsByKey.get(tier);
            if (!group) {
                issues.push({ code: 'unknown_tier', tier, model: model.slug });
                continue;
            }
            if (!hasEffectiveChannels(group)) continue;
            if (!channelsById.has(entry.channel_id)) {
                issues.push({ code: 'missing_channel', channel_id: entry.channel_id, model: model.slug, tier });
                continue;
            }
            if (!group.newapi_channel_ids.includes(entry.channel_id)) {
                issues.push({
                    code: 'channel_not_owned_by_tier',
                    channel_id: entry.channel_id,
                    tier,
                    model: model.slug,
                });
                continue;
            }
            // The selected channel proves the model belongs to this tier, but
            // the tier is the routing unit: mirror the same alias/upstream
            // mapping to every registered member so new-api can apply its own
            // channel weights and failover.
            for (const channelId of group.newapi_channel_ids) {
                if (!channelsById.has(channelId)) {
                    issues.push({ code: 'missing_channel', channel_id: channelId, model: model.slug, tier });
                    continue;
                }
                const channelTargets = targets.get(channelId) ?? new Map();
                const previous = channelTargets.get(model.slug);
                if (previous && previous.upstream !== entry.upstream_model) {
                    issues.push({
                        code: 'mapping_conflict',
                        channel_id: channelId,
                        model: model.slug,
                        current: previous.upstream,
                        expected: entry.upstream_model,
                    });
                } else {
                    const assigned = previous ?? { upstream: entry.upstream_model, groups: new Set<string>() };
                    assigned.groups.add(group.newapi_group);
                    channelTargets.set(model.slug, assigned);
                    targets.set(channelId, channelTargets);
                }
            }
        }
    }

    const routedModelNames = new Set(
        input.channels.filter(({ status }) => status === 1).flatMap(({ models }) => parseList(models)),
    );
    const channels = input.channels.flatMap((channel): ModelPublishChannelPlan[] => {
        const desired = targets.get(channel.id);
        if (!desired?.size) return [];
        const invalidModels = !Object.hasOwn(channel, 'models') || !validModels(channel.models);
        const invalidMapping = !Object.hasOwn(channel, 'model_mapping') || !validMapping(channel.model_mapping);
        if (invalidModels) issues.push({ code: 'invalid_channel_models', channel_id: channel.id });
        if (invalidMapping) issues.push({ code: 'invalid_channel_mapping', channel_id: channel.id });
        if (invalidModels || invalidMapping) return [];

        const models = new Set(parseList(channel.models));
        const mapping = parseMapping(channel.model_mapping);
        const mappedNames = Object.keys(mapping);
        const resolveUpstream = (slug: string) => resolveConfiguredUpstream(slug, mapping, mappedNames);
        const configuredUpstreams = new Set([...models].filter((slug) => slug.trim() === slug).map(resolveUpstream));
        const mappingTargets = new Set(Object.values(mapping));
        const liveNames = new Set([...models, ...mappingTargets]);
        const nativeGroups =
            typeof channel.group === 'string' ? parseList(channel.group).map((name) => name.trim()) : [];
        const changes = [...desired].map(([slug, { upstream: to, groups }]): ModelPublishDecision => {
            const current = mapping[slug];
            const listed = models.has(slug);
            const from = current ?? (listed ? slug : null);
            const item = { slug, from, to };
            // A same-name catalog entry uses the name registered in new-api.
            // The channel can already remap that name for its provider.
            if (listed && slug === to && current !== undefined && current !== slug && resolveUpstream(slug) !== null) {
                return { ...item, to: current, status: 'unnecessary', reason: 'existing_channel_mapping' };
            }
            if (current !== undefined && (current !== to || (listed && resolveUpstream(slug) !== to)))
                return { ...item, status: 'blocked', reason: 'mapping_conflict' };
            if (listed && current === to) return { ...item, status: 'unnecessary', reason: 'same_mapping' };
            if (listed && slug === to) {
                return resolveUpstream(slug) === to
                    ? { ...item, status: 'unnecessary', reason: 'same_name' }
                    : { ...item, from: null, status: 'blocked', reason: 'unverified_upstream' };
            }
            // A new mapping must not intercept another alias or a model using a reasoning suffix.
            const addsMapping = current === undefined && slug !== to;
            const affectsExistingRoute =
                addsMapping && [...liveNames].some((name) => name === slug || isModelVariant(name, slug));
            const bareSlug = slug.slice(slug.lastIndexOf('/') + 1);
            const hasReasoningSuffix =
                slug.includes('@') ||
                (/^(?:gpt-|o[1-9]|claude-|gemini-)/.test(bareSlug) &&
                    /-(?:max|xhigh|high|medium|low|minimal|none|thinking(?:-[+-]?\d+)?|nothinking)$/.test(bareSlug));
            const replacesFallback =
                hasReasoningSuffix && [...routedModelNames].some((name) => isModelVariant(slug, name));
            if (listed || affectsExistingRoute || replacesFallback)
                return { ...item, status: 'blocked', reason: 'would_replace_direct_route' };
            if (channel.status !== 1 || !configuredUpstreams.has(to) || resolveUpstream(to) !== to)
                return { ...item, status: 'blocked', reason: 'unverified_upstream' };
            if (!nativeGroups.length || nativeGroups.some((group) => !groups.has(group)))
                return { ...item, status: 'blocked', reason: 'channel_group_mismatch' };
            return { ...item, status: 'eligible', reason: 'new_model' };
        });
        return [{ id: channel.id, name: channel.name ?? null, changes }];
    });
    return { blocked: issues.length > 0, issues, channels };
}

function signingSecret(): string {
    const secret = process.env.PORTAL_JWT_SECRET;
    if (!secret) throw new ModelPublishError('publish_unavailable', '模型发布签名配置不可用，请检查服务配置。', 503);
    return secret;
}

function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object')
        return `{${Object.entries(value as Record<string, unknown>)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
            .join(',')}}`;
    return JSON.stringify(value) ?? 'null';
}

function issueToken(tenantId: string, input: ModelPublishInput, plan: ModelPublishPlan, timestamp: number): string {
    const snapshot = { ...input, channels: input.channels.map(channelConfig) };
    const payload = canonical({ purpose: 'portal-model-publish-v2', tenantId, timestamp, snapshot, plan });
    return `${timestamp}.${createHmac('sha256', signingSecret()).update(payload).digest('hex')}`;
}

function verifyToken(token: string, tenantId: string, input: ModelPublishInput, plan: ModelPublishPlan): void {
    const match = /^(\d{13})\.([a-f0-9]{64})$/.exec(token);
    const timestamp = Number(match?.[1]);
    if (
        !match ||
        !Number.isSafeInteger(timestamp) ||
        Date.now() - timestamp > 10 * 60_000 ||
        timestamp > Date.now() + 30_000
    )
        throw new ModelPublishError('preview_stale', '预览已过期，请重新读取模型和渠道后再确认发布。');
    const expected = issueToken(tenantId, input, plan, timestamp).split('.')[1];
    const actual = Buffer.from(match[2], 'hex');
    const expectedBytes = Buffer.from(expected, 'hex');
    if (actual.length !== expectedBytes.length || !timingSafeEqual(actual, expectedBytes))
        throw new ModelPublishError('preview_stale', '模型或 new-api 渠道已变化，请重新预览后再确认发布。');
}

function channelConfig(channel: ModelPublishChannel) {
    const {
        used_quota,
        balance,
        balance_detail,
        balance_updated_time,
        test_time,
        response_time,
        channel_info,
        ...config
    } = channel;
    void [used_quota, balance, balance_detail, balance_updated_time, test_time, response_time];
    if (channel_info && typeof channel_info === 'object') {
        const { multi_key_polling_index, ...info } = channel_info as Record<string, unknown>;
        void multi_key_polling_index;
        return { ...config, channel_info: info };
    }
    return { ...config, channel_info };
}

async function readPublishInput(
    tenantId: string,
    db: Pick<Prisma.TransactionClient, 'catalogModel' | 'channelGroup'> = prisma,
): Promise<ModelPublishInput> {
    const [groups, models] = await Promise.all([
        db.channelGroup.findMany({
            where: { tenant_id: tenantId, enabled: true },
            orderBy: [{ tier_level: 'asc' }, { key: 'asc' }],
            select: {
                key: true,
                enabled: true,
                newapi_channel_ids: true,
                newapi_group: true,
                is_default: true,
                upstream_synced_at: true,
            },
        }),
        db.catalogModel.findMany({
            where: { tenant_id: tenantId },
            orderBy: [{ sort_order: 'asc' }, { slug: 'asc' }],
            select: { id: true, slug: true, enabled: true, upstream_map: true },
        }),
    ]);
    const modelChannelIds = models
        .filter((model) => model.enabled)
        .flatMap((model) =>
            model.upstream_map && typeof model.upstream_map === 'object' && !Array.isArray(model.upstream_map)
                ? Object.values(model.upstream_map).flatMap((entry) => {
                      const channelId =
                          entry && typeof entry === 'object' && !Array.isArray(entry)
                              ? (entry as Record<string, unknown>).channel_id
                              : null;
                      return Number.isSafeInteger(channelId) ? [channelId as number] : [];
                  })
                : [],
        );
    const channelIds = [
        ...new Set(
            [...groups.flatMap((group) => group.newapi_channel_ids), ...modelChannelIds].filter(
                (id) => Number.isSafeInteger(id) && id > 0,
            ),
        ),
    ].sort((a, b) => a - b);
    const channels = await Promise.all(
        channelIds.map(async (id) => {
            try {
                return await getChannelStrict(id);
            } catch (error) {
                const status = error instanceof NewApiError ? `（HTTP ${error.status}）` : '';
                throw new ModelPublishError(
                    'channel_read_failed',
                    `读取渠道 #${id} 失败${status}，无法生成安全预览；本次尚未提交渠道修改。`,
                    502,
                );
            }
        }),
    );
    return {
        groups,
        models: models.map((model) => ({
            id: model.id,
            slug: model.slug,
            enabled: model.enabled,
            upstream_map: model.upstream_map,
        })),
        channels: channels as ModelPublishChannel[],
    };
}

export interface ModelPublishPreview {
    preview_token: string;
    channels: ModelPublishChannelPlan[];
    blocked: ModelPublishIssue[] | null;
}

function publicPreview(plan: ModelPublishPlan, token: string): ModelPublishPreview {
    return { preview_token: token, channels: plan.channels, blocked: plan.blocked ? plan.issues : null };
}

/** Read Portal models and live new-api channels and return a signed, redacted preview. */
export async function previewModelPublish(tenantId: string) {
    const input = await readPublishInput(tenantId);
    const plan = buildModelPublishPlan(input);
    const timestamp = Date.now();
    return publicPreview(plan, issueToken(tenantId, input, plan, timestamp));
}

async function auditPublishedChannel(
    tenantId: string,
    userId: string | null,
    channelId: number,
    addedModels: number,
    addedMappings: number,
): Promise<void> {
    try {
        await prisma.adminAuditLog.create({
            data: {
                admin_user_id: userId,
                admin_email: null,
                level: userId ? 'super' : 'break_glass',
                action: 'model_catalog_publish',
                method: 'POST',
                path: '/api/admin/model-publish',
                target: `channel:${channelId}`,
                params: JSON.stringify({
                    tenant_id: tenantId,
                    channel_id: channelId,
                    added_models: addedModels,
                    added_mappings: addedMappings,
                }),
                client_ip: null,
                user_agent: null,
            },
        });
    } catch {
        // A successful new-api write must remain successful if the best-effort
        // audit sink is temporarily unavailable. The channel id is the only
        // value logged, never the channel object or its credentials.
        console.warn('[model-publish-audit] write failed', { channel_id: channelId });
    }
}

function publishedStateMatches(confirmed: ModelPublishChannel, expected: ModelPublishChannel): boolean {
    return (
        canonical(parseList(confirmed.models)) === canonical(parseList(expected.models)) &&
        canonical(parseMapping(confirmed.model_mapping)) === canonical(parseMapping(expected.model_mapping))
    );
}

function partialPublishSuffix(appliedChannels: number): string {
    return appliedChannels > 0
        ? `此前已有 ${appliedChannels} 个渠道写入并回读确认，请重新预览核对后再继续。`
        : '本次尚未确认任何渠道写入，请检查状态后重新预览。';
}

/** Re-read the signed preview and apply only explicit, still-eligible selections. */
export async function applyModelPublish(
    tenantId: string,
    userId: string | null,
    token: string,
    selections: ModelPublishSelection[],
) {
    return prisma.$transaction((tx) => applyModelPublishLocked(tx, tenantId, userId, token, selections), {
        timeout: 120_000,
    });
}

async function applyModelPublishLocked(
    tx: Prisma.TransactionClient,
    tenantId: string,
    userId: string | null,
    token: string,
    selections: ModelPublishSelection[],
) {
    const [lock] = await tx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended('portal.model-publish', 0)) AS locked
    `;
    if (!lock?.locked) throw new ModelPublishError('publish_busy', '有模型正在同步，请稍后重新预览。');

    const input = await readPublishInput(tenantId, tx);
    const plan = buildModelPublishPlan(input);
    verifyToken(token, tenantId, input, plan);
    if (plan.blocked)
        throw new ModelPublishError('publish_blocked', '模型映射存在冲突或拓扑不完整，请先修正后重新预览。');
    if (selections.length === 0) throw new ModelPublishError('selection_required', '请选择要同步的模型。', 400);

    const byChannel = new Map<number, Map<string, ModelPublishDecision>>();
    for (const selection of selections) {
        const { channel_id, slug } = selection;
        const item = plan.channels.find(({ id }) => id === channel_id)?.changes.find((change) => change.slug === slug);
        if (item?.status !== 'eligible')
            throw new ModelPublishError('selection_blocked', '选择包含不可同步的模型，请重新预览。');
        const selectedModels = byChannel.get(channel_id) ?? new Map();
        if (selectedModels.has(slug)) throw new ModelPublishError('invalid_input', '同一渠道的模型只能选择一次。', 400);
        selectedModels.set(slug, item);
        byChannel.set(channel_id, selectedModels);
    }

    const selected = input.channels.filter(({ id }) => byChannel.has(id));
    const readCurrent = async (channel: ModelPublishChannel, appliedChannels: number) => {
        const latest = await getChannelStrict(channel.id).catch(() => {
            throw new ModelPublishError(
                'channel_read_failed',
                `读取渠道 #${channel.id} 失败。${partialPublishSuffix(appliedChannels)}`,
                502,
            );
        });
        if (canonical(channelConfig(latest)) !== canonical(channelConfig(channel)))
            throw new ModelPublishError(
                'preview_stale',
                `渠道 #${channel.id} 在发布前发生变化。${partialPublishSuffix(appliedChannels)}`,
            );
        return latest;
    };
    // Check every selected channel before the first write, and re-read later
    // channels again before their own update if another write intervened.
    await Promise.all(selected.map((channel) => readCurrent(channel, 0)));

    let appliedChannels = 0;
    for (const channel of selected) {
        const items = byChannel.get(channel.id)!;
        const latest = await readCurrent(channel, appliedChannels);
        const mapping = parseMapping(latest.model_mapping);
        const models = [...parseList(latest.models), ...items.keys()];
        let mappingsAdded = 0;
        for (const { slug, to } of items.values()) {
            if (slug !== to && !Object.hasOwn(mapping, slug)) {
                mapping[slug] = to;
                mappingsAdded++;
            }
        }
        const next = {
            ...latest,
            models: modelsValue(latest.models, models),
            model_mapping: mappingsAdded > 0 ? mappingValue(latest.model_mapping, mapping) : latest.model_mapping,
        };

        // Check that the transaction still owns the publish lock before writing to new-api.
        await tx.$queryRaw`SELECT 1`;
        const updated = await updateChannelStrict(next).then(
            () => true,
            () => false,
        );
        const confirmed = await getChannelStrict(channel.id).catch(() => null);
        const configMatches = confirmed !== null && publishedStateMatches(confirmed, next);
        if (!updated || !configMatches) {
            const detail = configMatches ? '配置已写入，但 new-api 未确认路由更新。' : '写入结果未确认。';
            throw new ModelPublishError(
                'publish_unverified',
                `渠道 #${channel.id} ${detail}${partialPublishSuffix(appliedChannels)}`,
                502,
            );
        }
        appliedChannels++;
        await auditPublishedChannel(tenantId, userId, channel.id, items.size, mappingsAdded);
    }

    return { applied: { channels: appliedChannels, models: selections.length } };
}
