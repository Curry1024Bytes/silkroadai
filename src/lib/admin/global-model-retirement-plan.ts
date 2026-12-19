export interface RetirementCatalogModel {
    id: string;
    slug: string;
    display_name: string;
    enabled: boolean;
    archived: boolean;
    updated_at: Date | string;
    upstream_map: unknown;
    pending_upstream_map: unknown;
}

export interface RetirementChannel {
    id: number;
    name?: unknown;
    status?: unknown;
    models?: unknown;
    model_mapping?: unknown;
    [key: string]: unknown;
}

export interface GlobalRetirementBlocker {
    channel_id: number;
    channel_name: string;
    model_slug: string;
    model_name: string;
    shared_identifiers: string[];
}

export interface GlobalRetirementChannelChange {
    id: number;
    name: string;
    status: number | null;
    removed_models: string[];
    removed_mapping_keys: string[];
    before_models: string[];
    after_models: string[];
    before_mapping: Record<string, string>;
    after_mapping: Record<string, string>;
    models_format: 'string' | 'array';
    mapping_format: 'string' | 'object';
}

export interface GlobalModelRetirementPlan {
    target_names: string[];
    channels: GlobalRetirementChannelChange[];
    blockers: GlobalRetirementBlocker[];
}

export class GlobalModelRetirementPlanError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'GlobalModelRetirementPlanError';
    }
}

function readUpstreamRoutes(value: unknown, slug: string): Array<{ channel_id: number; upstream_model: string }> {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new GlobalModelRetirementPlanError(`模型「${slug}」的上游映射格式不完整，不能安全全局下架。`);
    const routes: Array<{ channel_id: number; upstream_model: string }> = [];
    for (const entry of Object.values(value)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry))
            throw new GlobalModelRetirementPlanError(`模型「${slug}」的上游映射格式不完整，不能安全全局下架。`);
        const route = entry as Record<string, unknown>;
        if (
            !Number.isSafeInteger(route.channel_id) ||
            Number(route.channel_id) <= 0 ||
            typeof route.upstream_model !== 'string' ||
            !route.upstream_model.trim()
        )
            throw new GlobalModelRetirementPlanError(`模型「${slug}」的上游映射格式不完整，不能安全全局下架。`);
        routes.push({ channel_id: Number(route.channel_id), upstream_model: route.upstream_model.trim() });
    }
    return routes;
}

function parseModels(value: unknown, channelId: number): { names: string[]; format: 'string' | 'array' } {
    if (typeof value === 'string') {
        if (value === '') return { names: [], format: 'string' };
        const names = value.split(',').map((name) => name.trim());
        if (names.some((name) => !name))
            throw new GlobalModelRetirementPlanError(`渠道 #${channelId} 的模型清单格式异常，已停止以免误清其他模型。`);
        return { names, format: 'string' };
    }
    if (Array.isArray(value) && value.every((name) => typeof name === 'string' && name.trim()))
        return { names: value.map((name) => (name as string).trim()), format: 'array' };
    throw new GlobalModelRetirementPlanError(`渠道 #${channelId} 的模型清单格式异常，已停止以免误清其他模型。`);
}

function parseMapping(value: unknown, channelId: number): { map: Record<string, string>; format: 'string' | 'object' } {
    let parsed = value;
    let format: 'string' | 'object' = 'object';
    if (typeof value === 'string') {
        format = 'string';
        if (!value.trim()) return { map: {}, format };
        try {
            parsed = JSON.parse(value);
        } catch {
            throw new GlobalModelRetirementPlanError(`渠道 #${channelId} 的模型映射不是合法 JSON，已停止操作。`);
        }
    }
    if (parsed === null) return { map: {}, format };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new GlobalModelRetirementPlanError(`渠道 #${channelId} 的模型映射格式异常，已停止操作。`);
    const map: Record<string, string> = Object.create(null);
    for (const [key, target] of Object.entries(parsed)) {
        if (!key.trim() || typeof target !== 'string' || !target.trim())
            throw new GlobalModelRetirementPlanError(`渠道 #${channelId} 的模型映射格式异常，已停止操作。`);
        map[key] = target;
    }
    return { map, format };
}

function modelRoutes(model: RetirementCatalogModel): Array<{ channel_id: number; upstream_model: string }> {
    const routes: Array<{ channel_id: number; upstream_model: string }> = [];
    routes.push(...readUpstreamRoutes(model.upstream_map, model.slug));
    routes.push(...readUpstreamRoutes(model.pending_upstream_map, model.slug));
    return routes;
}

function channelLabel(channel: RetirementChannel): string {
    return typeof channel.name === 'string' && channel.name.trim() ? channel.name.trim() : `#${channel.id}`;
}

/** Plan an exact, cross-catalog-safe removal from every new-api channel. */
export function buildGlobalModelRetirementPlan(args: {
    target: RetirementCatalogModel;
    catalog: RetirementCatalogModel[];
    channels: RetirementChannel[];
}): GlobalModelRetirementPlan {
    const { target, catalog, channels } = args;
    const targetNames = new Set([
        target.slug,
        ...readUpstreamRoutes(target.upstream_map, target.slug).map((route) => route.upstream_model),
        ...readUpstreamRoutes(target.pending_upstream_map, target.slug).map((route) => route.upstream_model),
    ]);
    const changes: GlobalRetirementChannelChange[] = [];
    const blockers: GlobalRetirementBlocker[] = [];

    for (const channel of [...channels].sort((a, b) => a.id - b.id)) {
        const parsedModels = parseModels(channel.models, channel.id);
        const parsedMapping = parseMapping(channel.model_mapping, channel.id);
        // New-api model_mapping is directed: alias -> target. Walk upstream
        // aliases backwards only, so removing a target alias never consumes
        // its unrelated destination or neighboring routes.
        const removedNames = new Set(targetNames);
        const removedMappingKeys = new Set<string>();

        // Remove target mappings and aliases that eventually route to a target.
        let expanded = true;
        while (expanded) {
            expanded = false;
            for (const [key, value] of Object.entries(parsedMapping.map)) {
                if (removedNames.has(key)) removedMappingKeys.add(key);
                if (removedNames.has(value)) {
                    removedMappingKeys.add(key);
                }
                if (!removedNames.has(key) && removedNames.has(value)) {
                    removedNames.add(key);
                    expanded = true;
                }
            }
        }

        const removedModels = parsedModels.names.filter((name) => removedNames.has(name));
        const mappingKeys = [...removedMappingKeys].sort();
        if (!removedModels.length && !mappingKeys.length) continue;

        // Do not silently break a second Portal model that shares a channel route or alias.
        const shared = new Map<string, { model: RetirementCatalogModel; identifiers: Set<string> }>();
        for (const other of catalog) {
            if (other.id === target.id) continue;
            const routeNames = new Set([
                ...modelRoutes(other)
                    .filter((route) => route.channel_id === channel.id)
                    .map((route) => route.upstream_model),
            ]);
            for (const name of removedNames) {
                if (!routeNames.has(name) && !(other.slug === name && parsedModels.names.includes(name))) continue;
                const existing = shared.get(other.slug) ?? { model: other, identifiers: new Set<string>() };
                existing.identifiers.add(name);
                shared.set(other.slug, existing);
            }
        }
        for (const { model: other, identifiers } of shared.values()) {
            blockers.push({
                channel_id: channel.id,
                channel_name: channelLabel(channel),
                model_slug: other.slug,
                model_name: other.display_name,
                shared_identifiers: [...identifiers].sort(),
            });
        }

        const afterMapping = Object.fromEntries(
            Object.entries(parsedMapping.map).filter(([key]) => !removedMappingKeys.has(key)),
        );
        changes.push({
            id: channel.id,
            name: channelLabel(channel),
            status: typeof channel.status === 'number' ? channel.status : null,
            removed_models: [...new Set(removedModels)].sort(),
            removed_mapping_keys: mappingKeys,
            before_models: parsedModels.names,
            after_models: parsedModels.names.filter((name) => !removedNames.has(name)),
            before_mapping: parsedMapping.map,
            after_mapping: afterMapping,
            models_format: parsedModels.format,
            mapping_format: parsedMapping.format,
        });
    }

    const uniqueBlockers = new Map<string, GlobalRetirementBlocker>();
    for (const blocker of blockers) {
        const key = `${blocker.channel_id}\0${blocker.model_slug}`;
        uniqueBlockers.set(key, blocker);
    }

    return {
        target_names: [...targetNames].sort(),
        channels: changes,
        blockers: [...uniqueBlockers.values()].sort(
            (a, b) => a.channel_id - b.channel_id || a.model_slug.localeCompare(b.model_slug),
        ),
    };
}
