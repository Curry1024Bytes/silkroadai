import 'server-only';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { ChannelGroupTopology } from '@/lib/channel-group-topology';
import { prisma } from '@/lib/db';
import { HIDDEN_MODELS } from '@/lib/models/categorize';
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

/** An explicit owner is accepted for recovery only, through a persistent unresolved round. */
export async function loadQualityMonitorAccount(portalUserId?: string) {
    const id = portalUserId ?? qualityMonitorUserId();
    if (!id) return null;
    const user = await prisma.user.findFirst({
        where: {
            id,
            OR: [{ tenant_id: PLATFORM_TENANT_ID }, { tenant_id: null }],
            ...(portalUserId === undefined
                ? {
                      status: 'active',
                      role: 'customer',
                      billing_mode: 'newapi',
                      newapi_username: { not: null },
                      owned_partner_tenant: null,
                  }
                : {}),
        },
        select: { id: true, newapi_user_id: true, newapi_access_token: true },
    });
    if (
        !user ||
        user.newapi_user_id == null ||
        !Number.isSafeInteger(user.newapi_user_id) ||
        user.newapi_user_id <= 0 ||
        !user.newapi_access_token ||
        /[\s]/.test(user.newapi_access_token)
    )
        return null;

    if (portalUserId !== undefined) {
        const previousLease = await prisma.modelQualityRoundKey.findFirst({
            where: { portal_user_id: user.id, newapi_user_id: user.newapi_user_id, deleted_at: null },
            select: { id: true },
        });
        if (!previousLease) return null;
    }
    return { portalUserId: user.id, auth: { accessToken: user.newapi_access_token, userId: user.newapi_user_id } };
}
