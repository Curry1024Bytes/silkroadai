export type ChannelGroupEnabledFilter = 'all' | 'enabled' | 'disabled';
export type ChannelGroupBillingFilter = 'all' | 'token' | 'request' | 'second' | 'unset';
export type ChannelGroupModelTypeFilter = 'all' | 'video' | 'image' | 'text' | 'audio' | 'embedding';

export const CHANNEL_GROUP_MODEL_TYPES: readonly Exclude<ChannelGroupModelTypeFilter, 'all'>[] = [
    'video',
    'image',
    'text',
    'audio',
    'embedding',
];

export interface SearchableChannelGroup {
    key: string;
    display_name: string;
    newapi_group: string;
    description: string | null;
    newapi_channel_ids?: readonly number[] | null;
    enabled: boolean;
    billing_unit?: 'token' | 'image' | 'second' | 'call' | null;
    model_type_counts?: Partial<Record<Exclude<ChannelGroupModelTypeFilter, 'all'>, number>>;
}

export function countChannelGroupsByModelType<T extends SearchableChannelGroup>(
    groups: readonly T[],
): Partial<Record<Exclude<ChannelGroupModelTypeFilter, 'all'>, number>> {
    const counts: Partial<Record<Exclude<ChannelGroupModelTypeFilter, 'all'>, number>> = {};
    for (const type of CHANNEL_GROUP_MODEL_TYPES) {
        const count = groups.filter((group) => (group.model_type_counts?.[type] ?? 0) > 0).length;
        if (count > 0) counts[type] = count;
    }
    return counts;
}

export function filterChannelGroups<T extends SearchableChannelGroup>(
    groups: readonly T[],
    searchQuery: string,
    enabledFilter: ChannelGroupEnabledFilter,
    billingFilter: ChannelGroupBillingFilter = 'all',
    modelTypeFilter: ChannelGroupModelTypeFilter = 'all',
): T[] {
    const terms = searchQuery.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);

    return groups.filter((group) => {
        if (enabledFilter === 'enabled' && !group.enabled) return false;
        if (enabledFilter === 'disabled' && group.enabled) return false;

        if (billingFilter === 'unset' && group.billing_unit != null) return false;
        if (billingFilter === 'token' && group.billing_unit !== 'token') return false;
        if (billingFilter === 'second' && group.billing_unit !== 'second') return false;
        if (billingFilter === 'request' && group.billing_unit !== 'call' && group.billing_unit !== 'image')
            return false;
        if (modelTypeFilter !== 'all' && (group.model_type_counts?.[modelTypeFilter] ?? 0) <= 0) return false;

        const searchableText = [
            group.key,
            group.display_name,
            group.newapi_group,
            group.description ?? '',
            (group.newapi_channel_ids ?? []).join(' '),
        ]
            .join(' ')
            .toLocaleLowerCase();

        return terms.every((term) => searchableText.includes(term));
    });
}
