import { AIGAS_SEEDANCE_CALL_MODELS } from '@/lib/aigas-seedance-call';
import type { TierPricing } from '@/lib/models/machine-catalog';

export const SD_SPECIAL_GROUP = 'SD特惠';

type Resolution = '480p' | '720p' | '1080p' | '4k';
type Variant = readonly [sku: string, minSeconds: number, maxSeconds: number];
type VideoSpec = { withVideo?: Variant; withoutVideo: Variant };
export type SdSpecialZone = 'activity' | 'official' | 'special';
type ModelSpec = { zone: SdSpecialZone; specs: Partial<Record<Resolution, VideoSpec>> };

const fullHd = ['sd-2.5-1080P', 4, 30] as const;

// Hidden on the normal SD path. The dedicated call group has its own checks.
const stagedAigasSeedanceSkus = new Set([
    'sd-2-vip-1080-novideo',
    'sd-2-vip-4k-novideo',
    'sd-2.5-4K-novideo',
    'sd-2.5-官方版-1080p',
    'sd-2.6-1080',
    'sd-2.6-1080-novideo',
    'sd-2.6-4k',
    'sd-2.6-4k-novideo',
    'sd-2.6-720',
    'sd-2.6-720-novideo',
    'sd-2.6-flash-1080',
    'sd-2.6-flash-1080-novideo',
    'sd-2.6-flash-720',
    'sd-2.6-flash-720-novideo',
    ...AIGAS_SEEDANCE_CALL_MODELS,
]);

function sharedVideoSpec(sku: string, minSeconds: number, maxSeconds: number): VideoSpec {
    const variant: Variant = [sku, minSeconds, maxSeconds];
    return { withVideo: variant, withoutVideo: variant };
}

// Exact new-api IDs. Group prices are read from the catalog for the selected SKU.
export const SD_SPECIAL_MODELS = {
    'sd-2-mini': {
        zone: 'activity',
        specs: {
            '480p': { withVideo: ['sd-2-mini-480', 5, 15], withoutVideo: ['sd-2-mini-480-novideo', 4, 15] },
            '720p': { withVideo: ['sd-2-mini-720', 4, 15], withoutVideo: ['sd-2-mini-720-novideo', 4, 15] },
        },
    },
    'sd-2-fast': {
        zone: 'activity',
        specs: {
            '480p': { withVideo: ['sd-2-fast-480', 4, 15], withoutVideo: ['sd-2-fast-480-novideo', 4, 15] },
            '720p': { withVideo: ['sd-2-fast-720', 4, 15], withoutVideo: ['sd-2-fast-720-novideo', 4, 15] },
        },
    },
    'sd-2-vip': {
        zone: 'activity',
        specs: {
            '480p': { withVideo: ['sd-2-vip-480', 4, 15], withoutVideo: ['sd-2-vip-480-novideo', 4, 15] },
            '720p': { withVideo: ['sd-2-vip-720', 5, 15], withoutVideo: ['sd-2-vip-720-novideo', 4, 15] },
            '1080p': { withoutVideo: ['sd-2-vip-1080', 4, 15] },
            '4k': { withoutVideo: ['sd-2-vip-4k', 4, 15] },
        },
    },
    'sd-2.5': {
        zone: 'activity',
        specs: {
            '480p': { withVideo: ['sd-2.5-480P', 4, 30], withoutVideo: ['sd-2.5-480P-novideo', 4, 30] },
            '720p': { withVideo: ['sd-2.5-720P', 4, 30], withoutVideo: ['sd-2.5-720P-novideo', 4, 30] },
            '1080p': { withVideo: fullHd, withoutVideo: ['sd-2.5-1080P-novideo', 4, 30] },
            '4k': { withoutVideo: ['sd-2.5-4k', 4, 30] },
        },
    },
    'sd-2.5-flash': {
        zone: 'activity',
        specs: {
            '480p': { withVideo: ['sd-2.5-flash-480P', 4, 30], withoutVideo: ['sd-2.5-flash-480-novideo', 4, 30] },
        },
    },
    'sd-2.0-mini-官方版': {
        zone: 'official',
        specs: {
            '480p': sharedVideoSpec('sd-2.0-mini-官方版-480p', 4, 15),
            '720p': sharedVideoSpec('sd-2.0-mini-官方版-720p', 4, 15),
        },
    },
    'sd-2.0-fast-官方版': {
        zone: 'official',
        specs: {
            '480p': sharedVideoSpec('sd-2.0-fast-官方版-480p', 5, 15),
            '720p': sharedVideoSpec('sd-2.0-fast-官方版-720p', 5, 15),
        },
    },
    'sd-2.0-官方版': {
        zone: 'official',
        specs: {
            '480p': sharedVideoSpec('sd-2.0-官方版-480p', 4, 15),
            '720p': sharedVideoSpec('sd-2.0-官方版-720p', 4, 15),
        },
    },
    'sd-2.5-官方版': {
        zone: 'official',
        specs: {
            '480p': sharedVideoSpec('sd-2.5-官方版-480p', 4, 30),
            '720p': sharedVideoSpec('sd-2.5-官方版-720p', 4, 30),
        },
    },
    'sd-2.5-限时特价': {
        zone: 'special',
        specs: {
            '480p': sharedVideoSpec('sd-2.5-480P-限时特价', 4, 30),
            '720p': sharedVideoSpec('sd-2.5-720P-限时特价', 4, 30),
        },
    },
} as const satisfies Record<string, ModelSpec>;

export type SdSpecialModel = keyof typeof SD_SPECIAL_MODELS;

export function isSdSpecialPublicModel(id: string): id is SdSpecialModel {
    return Object.hasOwn(SD_SPECIAL_MODELS, id);
}

/**
 * Reference-audio support is an explicit integration capability. Keep this
 * helper beside the public model map so every caller uses the same allowlist.
 */
export function supportsSdSpecialReferenceAudio(id: string): boolean {
    return id === 'sd-2-vip' || id === 'sd-2.5-flash';
}

function expandedModelsEnabled(): boolean {
    return process.env.PORTAL_SD_EXPANDED_MODELS_ENABLED === 'true';
}

export function sdSpecialZone(model: string): SdSpecialZone | undefined {
    return isSdSpecialPublicModel(model) ? SD_SPECIAL_MODELS[model].zone : undefined;
}

export function isActiveSdSpecialModel(id: string): id is SdSpecialModel {
    return (
        isSdSpecialPublicModel(id) &&
        (SD_SPECIAL_MODELS[id].zone === 'activity' ||
            process.env.PORTAL_SD_OFFICIAL_AND_SPECIAL_ENABLED === 'true' ||
            expandedModelsEnabled())
    );
}

export function getActiveSdSpecialModels(): SdSpecialModel[] {
    return Object.keys(SD_SPECIAL_MODELS).filter(isActiveSdSpecialModel);
}

export function isSdSpecialLegacyModel(id: string): boolean {
    return (
        stagedAigasSeedanceSkus.has(id) ||
        publicModelBySku.has(id) ||
        /^(?:sd-2-(?:mini|fast|vip)|sd-2\.5(?:-flash)?)-(?:480|720|1080)p?(?:-novideo|-限时特价)?$/i.test(id) ||
        /^sd-2\.(?:0(?:-fast|-mini)?|5)-官方版-(?:480|720|1080)p?$/i.test(id)
    );
}

export function sdSpecialSpecs(model: SdSpecialModel): [Resolution, VideoSpec][] {
    const { zone, specs } = SD_SPECIAL_MODELS[model];
    const entries = Object.entries(specs) as [Resolution, VideoSpec][];
    if (!isActiveSdSpecialModel(model)) return [];
    if (zone !== 'activity' || expandedModelsEnabled()) return entries;

    return entries.flatMap(([resolution, spec]): [Resolution, VideoSpec][] => {
        if (resolution === '4k' || (resolution === '1080p' && model === 'sd-2-vip')) return [];
        if (resolution === '1080p' && model === 'sd-2.5' && process.env.PORTAL_SD_25_1080P_NOVIDEO_ENABLED !== 'true')
            return [[resolution, { withVideo: fullHd, withoutVideo: fullHd }]];
        return [[resolution, spec]];
    });
}

type SdSpecialSkuSpec = {
    sku: string;
    model: SdSpecialModel;
    resolution: Resolution;
    zone: SdSpecialZone;
    reference: 'any' | 'with' | 'without';
};

export function listSdSpecialSkuSpecs(): SdSpecialSkuSpec[] {
    return Object.keys(SD_SPECIAL_MODELS)
        .filter(isSdSpecialPublicModel)
        .flatMap((model) => {
            const { zone, specs } = SD_SPECIAL_MODELS[model];
            return (Object.entries(specs) as [Resolution, VideoSpec][]).flatMap<SdSpecialSkuSpec>(
                ([resolution, spec]) => {
                    const sku = spec.withoutVideo[0];
                    const withVideo = spec.withVideo?.[0];
                    const base = { sku, model, resolution, zone };
                    if (withVideo === sku) return [{ ...base, reference: 'any' }];
                    const without = { ...base, reference: 'without' as const };
                    return withVideo ? [without, { ...base, sku: withVideo, reference: 'with' }] : [without];
                },
            );
        });
}

const publicModelBySku = new Map<string, SdSpecialModel>();
for (const model of Object.keys(SD_SPECIAL_MODELS).filter(isSdSpecialPublicModel)) {
    const specs: ModelSpec['specs'] = SD_SPECIAL_MODELS[model].specs;
    for (const spec of Object.values(specs)) {
        if (spec.withVideo) publicModelBySku.set(spec.withVideo[0], model);
        publicModelBySku.set(spec.withoutVideo[0], model);
    }
}

export function sdSpecialPublicModelForSku(sku: string): SdSpecialModel | undefined {
    return publicModelBySku.get(sku);
}

// Retired SKUs belong to existing tasks and logs only. Keep pricing and routing on the current catalog.
const taskModelBySku = new Map(publicModelBySku);
taskModelBySku.set('sd-2.5-flash-720P', 'sd-2.5-flash');
taskModelBySku.set('sd-2.5-flash-720-novideo', 'sd-2.5-flash');

export function sdSpecialTaskModelForSku(sku: string): SdSpecialModel | undefined {
    return taskModelBySku.get(sku);
}

export function isActiveSdSpecialSku(sku: string): boolean {
    const model = sdSpecialPublicModelForSku(sku);
    return (
        model !== undefined &&
        sdSpecialSpecs(model).some(([, spec]) => {
            return spec.withoutVideo[0] === sku || spec.withVideo?.[0] === sku;
        })
    );
}

export function sdSpecialLogModelNames(model: string): string[] | null {
    if (!isSdSpecialPublicModel(model)) return null;
    const names: string[] = [model];
    for (const [sku, taskModel] of taskModelBySku) {
        if (taskModel === model) names.push(sku);
    }
    return names;
}

/** Rewrite the model field in both supported video task envelopes. */
export function exposeSdSpecialTaskModel(body: unknown): boolean {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    const task = body as Record<string, unknown>;
    let changed = false;
    for (const candidate of [task, task.data]) {
        if (
            !candidate ||
            typeof candidate !== 'object' ||
            !('model' in candidate) ||
            typeof candidate.model !== 'string'
        )
            continue;
        const model = sdSpecialTaskModelForSku(candidate.model);
        if (model) {
            candidate.model = model;
            changed = true;
        }
    }
    return changed;
}

const legacyReferenceFields = [
    ['images', 'image'],
    ['videos', 'video'],
    ['audios', 'audio'],
] as const;

const orientationRatios = new Map([
    ['landscape', '16:9'],
    ['portrait', '9:16'],
    ['square', '1:1'],
]);

function normalizeSdSpecialReferences(references: unknown, legacy: readonly unknown[]) {
    if (references != null) {
        if (legacy.some((value) => value != null)) return { error: 'Use references or images/videos/audios' } as const;
        if (
            !Array.isArray(references) ||
            references.some((item) => !item || typeof item !== 'object' || Array.isArray(item))
        )
            return { error: 'references must be an array of reference objects' } as const;
        return { references };
    }
    const converted: { type: string; role: 'reference'; url: string }[] = [];
    for (const [index, links] of legacy.entries()) {
        if (links == null) continue;
        const [field, type] = legacyReferenceFields[index];
        if (!Array.isArray(links) || links.some((link) => typeof link !== 'string' || !link.trim()))
            return { error: `${field} must be an array of non-empty URL strings` } as const;
        for (const url of links) converted.push({ type, role: 'reference', url });
    }
    return { references: converted.length ? converted : undefined };
}

function normalizeSdSpecialAspectRatio(aspectRatio: unknown, ratio: unknown, orientation: unknown) {
    const orientationRatio = typeof orientation === 'string' ? orientationRatios.get(orientation) : undefined;
    if (orientation != null && orientationRatio === undefined)
        return { error: 'orientation must be landscape, portrait, or square' } as const;
    const values = [aspectRatio, ratio, orientationRatio].filter((value) => value != null);
    if (values.some((value) => typeof value !== 'string' || !value.trim()))
        return { error: 'aspect_ratio and ratio must be non-empty strings' } as const;
    if (new Set(values).size > 1) return { error: 'aspect_ratio, ratio, and orientation must agree' } as const;
    return { aspectRatio: values[0] as string | undefined };
}

export function resolveSdSpecialVideoRequest(body: Record<string, unknown>, model: SdSpecialModel) {
    const resolution = typeof body.resolution === 'string' ? body.resolution.toLowerCase() : '';
    const specs = sdSpecialSpecs(model);
    if (!specs.length) return { error: `${model} is unavailable` } as const;
    const spec = specs.find(([key]) => key === resolution)?.[1];
    if (!spec) return { error: `${model} requires resolution: ${specs.map(([key]) => key).join(', ')}` } as const;

    const { references, images, videos, audios, aspect_ratio, ratio, orientation, seconds, size, ...rest } = body;
    if (size != null) return { error: 'SD特惠 uses named resolution values. Remove size.' } as const;
    const assets = normalizeSdSpecialReferences(references, [images, videos, audios]);
    if (assets.error) return { error: assets.error } as const;
    const aspect = normalizeSdSpecialAspectRatio(aspect_ratio, ratio, orientation);
    if (aspect.error) return { error: aspect.error } as const;

    const hasVideo = assets.references?.some((item) => item.type === 'video');
    const variant = hasVideo ? spec.withVideo : spec.withoutVideo;
    if (!variant) return { error: `${model} at ${resolution} does not support reference video` } as const;
    const [sku, min, max] = variant;
    const durationFromSeconds = typeof seconds === 'string' && /^[0-9]+$/.test(seconds) ? Number(seconds) : undefined;
    if (seconds != null && !Number.isSafeInteger(durationFromSeconds))
        return { error: 'seconds must be an integer string' } as const;
    if (durationFromSeconds !== undefined && body.duration != null && durationFromSeconds !== body.duration)
        return { error: 'duration and seconds must match' } as const;
    const duration = body.duration ?? durationFromSeconds;
    if (typeof duration !== 'number' || !Number.isInteger(duration) || duration < min || duration > max) {
        return {
            error: `duration must be an integer between ${min} and ${max} seconds for ${model} at ${resolution}`,
        } as const;
    }
    return {
        body: {
            ...rest,
            model: sku,
            resolution,
            duration,
            ...(assets.references === undefined ? {} : { references: assets.references }),
            ...(aspect.aspectRatio === undefined ? {} : { aspect_ratio: aspect.aspectRatio }),
        },
    } as const;
}

/** Join prices only after each exact SKU has been scoped and priced for the viewer's group. */
export function sdSpecialPrices(
    model: SdSpecialModel,
    priceFor: (sku: string) => TierPricing | null | undefined,
): TierPricing | null {
    const without: Record<string, number> = {};
    const withVideo: Record<string, number> = {};
    function rate(sku: string, resolution: Resolution) {
        const details = priceFor(sku)?.billing_details;
        if (details?.mode !== 'media' || details.unit !== 'cny_per_second' || details.scheduled_discount) return null;
        return details.resolution_prices[resolution] ?? details.default_price;
    }
    for (const [resolution, spec] of sdSpecialSpecs(model)) {
        const off = rate(spec.withoutVideo[0], resolution);
        const on = spec.withVideo ? rate(spec.withVideo[0], resolution) : null;
        if (off != null) without[resolution] = off;
        if (on != null) withVideo[resolution] = on;
    }
    if (!Object.keys(without).length && !Object.keys(withVideo).length) return null;
    return {
        input_cny_per_1m: null,
        output_cny_per_1m: null,
        per_image_cny: null,
        billing_details: {
            version: 1,
            mode: 'media',
            unit: 'cny_per_second',
            default_price: null,
            resolution_prices: without,
            reference_video_prices: withVideo,
        },
    };
}
