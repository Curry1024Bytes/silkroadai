import 'server-only';
import { getCatalogSyncOptions, listChannelsForCatalogSync } from '@/lib/newapi/client';
import { readTaskPluginKey } from '@/lib/newapi/catalog-sync-advanced';
import { replacementChannel } from './channel-replacement';
import { syncPricesFromOptions, type RawSyncPrices } from '@/lib/newapi/catalog-sync-prices';

export interface SyncChannel {
    id: number;
    name: string;
    status: number;
    groups: string[];
    models: string[];
    taskPluginKey?: string;
}
export interface NewApiSyncSource {
    channels: SyncChannel[];
    groups: Record<string, string>;
    prices: RawSyncPrices;
}

export async function readNewApiSyncChannels(): Promise<SyncChannel[]> {
    const rows = await listChannelsForCatalogSync();
    return rows
        .map((row) => {
            if (typeof row.group !== 'string' || typeof row.models !== 'string' || !Number.isInteger(row.status))
                throw new Error('Incomplete channel metadata');
            const channel = replacementChannel(row);
            const taskPluginKey = readTaskPluginKey(row.type, row.setting);
            return {
                id: channel.id,
                name: channel.name,
                status: channel.status!,
                groups: channel.groups,
                models: channel.models,
                ...(taskPluginKey ? { taskPluginKey } : {}),
            };
        })
        .sort((a, b) => a.id - b.id);
}

export async function readNewApiSyncSource(): Promise<NewApiSyncSource> {
    const [channels, options] = await Promise.all([readNewApiSyncChannels(), getCatalogSyncOptions()]);
    const raw = options.UserUsableGroups;
    const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0)
        throw new Error('Missing usable groups');
    const groups: Record<string, string> = Object.create(null);
    for (const [group, label] of Object.entries(parsed)) {
        if (!group.trim() || typeof label !== 'string') throw new Error('Invalid usable group');
        if (!label.trim().startsWith('@')) groups[group] = label.trim() || group;
    }
    return {
        channels,
        groups,
        prices: syncPricesFromOptions(options),
    };
}
