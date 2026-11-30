import 'server-only';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { ChannelGroupTopology } from '@/lib/channel-group-topology';
import { nativeTokenBindingMatches } from '@/lib/customer-pricing/token-binding';
import { prisma } from '@/lib/db';
import { HIDDEN_MODELS } from '@/lib/models/categorize';
import { getTokenForCustomer } from '@/lib/newapi/client';
import { formatTokenForDisplay } from '@/lib/newapi/token-format';
import { qualityMonitorUserId, type QualityProtocol } from './types';

export interface QualityTarget {
    groupId: string;
    groupKey: string;
    groupLabel: string;
    newapiGroup: string;
    modelId: string;
    modelSlug: string;
    modelLabel: string;
    protocol: QualityProtocol;
}

export async function listQualityTargets(): Promise<QualityTarget[]> {
    const [groups, models] = await Promise.all([
        prisma.channelGroup.findMany({
            where: { tenant_id: PLATFORM_TENANT_ID, enabled: true, upstream_present: true },
            orderBy: [{ tier_level: 'asc' }, { key: 'asc' }],
        }),
        prisma.catalogModel.findMany({
            where: { tenant_id: PLATFORM_TENANT_ID, enabled: true, archived: false, modality: 'chat' },
            select: { id: true, slug: true, vendor: true, display_name: true, upstream_map: true },
            orderBy: [{ sort_order: 'asc' }, { slug: 'asc' }],
        }),
    ]);
    if (groups.length === 0) return [];
    const topology = new ChannelGroupTopology(PLATFORM_TENANT_ID, groups);
    return groups.flatMap((group) => {
        if (group.newapi_group === 'auto') return [];
        return models.flatMap((model): QualityTarget[] => {
            const protocol =
                model.vendor === 'anthropic' || /^claude-/.test(model.slug)
                    ? 'messages'
                    : (model.vendor === 'openai' || /^gpt-/.test(model.slug)) && !/^gpt-image/.test(model.slug)
                      ? 'responses'
                      : null;
            if (!protocol || HIDDEN_MODELS.has(model.slug)) return [];
            const map = model.upstream_map;
            const entry =
                map && typeof map === 'object' && !Array.isArray(map) && Object.hasOwn(map, group.key)
                    ? map[group.key]
                    : null;
            if (
                !entry ||
                typeof entry !== 'object' ||
                Array.isArray(entry) ||
                typeof entry.channel_id !== 'number' ||
                !Number.isSafeInteger(entry.channel_id) ||
                typeof entry.upstream_model !== 'string' ||
                !entry.upstream_model.trim() ||
                topology.validateUpstreamMap({
                    [group.key]: { channel_id: entry.channel_id, upstream_model: entry.upstream_model },
                }).length
            )
                return [];

            return [
                {
                    groupId: group.id,
                    groupKey: group.key,
                    groupLabel: group.display_name,
                    newapiGroup: group.newapi_group,
                    modelId: model.id,
                    modelSlug: model.slug,
                    modelLabel: model.display_name,
                    protocol,
                },
            ];
        });
    });
}

export async function qualityTarget(groupId: string, modelId: string): Promise<QualityTarget | null> {
    return (
        (await listQualityTargets()).find((target) => target.groupId === groupId && target.modelId === modelId) ?? null
    );
}

function monitorAccount(userId: string) {
    return {
        user_id: userId,
        status: 'active' as const,
        model_limits_enabled: true,
        user: {
            OR: [{ tenant_id: PLATFORM_TENANT_ID }, { tenant_id: null }],
            status: 'active' as const,
            billing_mode: 'newapi' as const,
            newapi_user_id: { not: null },
            newapi_access_token: { not: null },
        },
    };
}

export async function listQualityTokens(targets: QualityTarget[]) {
    const userId = qualityMonitorUserId();
    if (!userId) return [];
    const tokens = await prisma.newApiToken.findMany({
        where: monitorAccount(userId),
        select: { id: true, key_alias: true, tier: true, model_limits: true },
        orderBy: { created_at: 'desc' },
    });
    const groups = new Map(targets.map((target) => [target.groupKey, target.groupId]));
    return tokens.flatMap(({ id, key_alias, tier, model_limits }) => {
        const groupId = groups.get(tier);
        return groupId ? [{ id, label: key_alias, groupId, modelSlugs: model_limits }] : [];
    });
}

export async function loadQualityCredential(target: QualityTarget, tokenId: string) {
    const userId = qualityMonitorUserId();
    if (!userId) return null;
    const token = await prisma.newApiToken.findFirst({
        where: {
            ...monitorAccount(userId),
            id: tokenId,
            tier: target.groupKey,
            model_limits: { has: target.modelSlug },
        },
        select: {
            newapi_token_id: true,
            newapi_token_value: true,
            user: { select: { newapi_user_id: true, newapi_access_token: true } },
        },
    });
    if (!token?.newapi_token_value || token.user.newapi_user_id == null || !token.user.newapi_access_token) return null;
    const live = await getTokenForCustomer(
        { userId: token.user.newapi_user_id, accessToken: token.user.newapi_access_token },
        token.newapi_token_id,
        5_000,
    );
    if (
        live.id !== token.newapi_token_id ||
        live.user_id !== token.user.newapi_user_id ||
        live.status !== 1 ||
        (live.expired_time !== -1 && live.expired_time * 1000 <= Date.now()) ||
        !live.model_limits_enabled ||
        !live.model_limits
            .split(',')
            .map((name) => name.trim())
            .includes(target.modelSlug) ||
        !nativeTokenBindingMatches(live, { group: target.newapiGroup, auto_groups: null, cross_group_retry: false })
    )
        return null;

    return {
        key: formatTokenForDisplay(token.newapi_token_value),
        newapiUserId: token.user.newapi_user_id,
        newapiTokenId: token.newapi_token_id,
    };
}
