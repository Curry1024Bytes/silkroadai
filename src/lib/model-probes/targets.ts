import 'server-only';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { ChannelGroupTopology } from '@/lib/channel-group-topology';
import { prisma } from '@/lib/db';
import { HIDDEN_MODELS } from '@/lib/models/categorize';
import { currentMemberships } from '@/lib/models/catalog-browser';
import { protocolFor, type ProbeTarget } from './plan';

export async function probeTargets(modelId?: string): Promise<ProbeTarget[]> {
    const scope = { tenant_id: PLATFORM_TENANT_ID, enabled: true };
    const [groups, models] = await Promise.all([
        prisma.channelGroup.findMany({ where: { ...scope, upstream_present: true } }),
        prisma.catalogModel.findMany({
            where: { ...scope, archived: false, ...(modelId && { id: modelId }) },
            select: { id: true, slug: true, modality: true, vendor: true, upstream_map: true },
        }),
    ]);
    if (!groups.length) return [];
    const topology = new ChannelGroupTopology(PLATFORM_TENANT_ID, groups);
    const byKey = new Map(groups.map((group) => [group.key, group]));
    return models.flatMap((model) => {
        const protocol = protocolFor(model);
        if (!protocol || HIDDEN_MODELS.has(model.slug)) return [];
        return currentMemberships(model.upstream_map, topology).flatMap((groupKey) => {
            const group = byKey.get(groupKey);
            if (!group || group.newapi_group === 'auto') return [];
            return [
                {
                    groupId: group.id,
                    modelId: model.id,
                    groupKey,
                    newapiGroup: group.newapi_group,
                    modelSlug: model.slug,
                    protocol,
                },
            ];
        });
    });
}
