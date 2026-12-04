import type { NewApiChannel } from '@/lib/newapi/client';

type ModelDescriptionIndex = Map<string, string | null>;

function record(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function description(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value : null;
}

export function readPricingDescriptions(value: unknown): ModelDescriptionIndex | null {
    const payload = record(value);
    if (payload?.success !== true || !Array.isArray(payload.data)) return null;

    const descriptions: ModelDescriptionIndex = new Map();
    for (const entry of payload.data) {
        const model = record(entry);
        if (typeof model?.model_name === 'string' && model.model_name && Object.hasOwn(model, 'description')) {
            descriptions.set(model.model_name, description(model.description));
        }
    }
    return descriptions;
}

export function readMarketplaceDescriptions(value: unknown): ModelDescriptionIndex | null {
    const payload = record(value);
    if (!Array.isArray(payload?.models)) return null;

    const descriptions: ModelDescriptionIndex = new Map();
    for (const entry of payload.models) {
        const model = record(entry);
        if (typeof model?.model_id === 'string' && model.model_id) {
            descriptions.set(model.model_id, description(model.description) ?? description(model.model_description));
        }
    }
    return descriptions;
}

/** Resolve the model sent to the supplier by the new-api channel's own mapping. */
export function supplierModelName(channel: NewApiChannel, registeredModel: string): string | undefined {
    const models = typeof channel.models === 'string' ? channel.models.split(',') : channel.models;
    if (!Array.isArray(models) || !models.includes(registeredModel)) return undefined;

    try {
        const raw: unknown =
            typeof channel.model_mapping === 'string' && channel.model_mapping
                ? JSON.parse(channel.model_mapping)
                : channel.model_mapping;
        if (raw == null || raw === '') return registeredModel;
        const mapping = record(raw);
        if (!mapping) return undefined;
        if (!Object.hasOwn(mapping, registeredModel)) return registeredModel;
        const mapped = mapping[registeredModel];
        return typeof mapped === 'string' && mapped.trim() ? mapped : undefined;
    } catch {
        return undefined;
    }
}
