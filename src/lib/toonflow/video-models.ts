import { z } from 'zod';
import type { ModelGroupInfo } from '@/lib/chat/model-groups';
import { HIDDEN_MODELS } from '@/lib/models/categorize';
import { parseCatalogBillingDetails } from '@/lib/models/catalog-pricing-details';
import { getActiveSdSpecialModels, SD_SPECIAL_GROUP, sdSpecialSpecs } from '@/lib/sd-special-video';

// Keep protocol limits aligned with the new-api plugins. Availability and rates
// come from the authenticated catalog, including the viewer's partner pricing.
const wide = ['16:9', '9:16'];
const wanRatios = ['16:9', '4:3', '1:1', '3:4', '9:16'];
const wanModel = /^wan3\.0-(480p|720p|1080p)(?:-prime)?-官方版$/;
const pixels = { '480p': 854 * 480, '720p': 1280 * 720, '1080p': 1920 * 1080, '4k': 3840 * 2160 };
type Resolution = keyof typeof pixels;
const seedanceProfiles = new Map<string, { resolutions: Resolution[]; maxSeconds: number }>([
    ['doubao-seedance-2-5-260628', { resolutions: ['480p', '720p', '1080p'], maxSeconds: 30 }],
    ['doubao-seedance-2-0-260128', { resolutions: ['480p', '720p', '1080p', '4k'], maxSeconds: 15 }],
    ['doubao-seedance-2-0-fast-260128', { resolutions: ['480p', '720p'], maxSeconds: 15 }],
    ['doubao-seedance-2-0-mini-260615', { resolutions: ['480p', '720p'], maxSeconds: 15 }],
    ['doubao-seedance-flash-261101', { resolutions: ['480p', '720p'], maxSeconds: 4 }],
]);

type VideoSpec = { resolution: string; min_seconds: number; max_seconds: number; ratios: string[] };
type VideoRoute = { group: string; specs: VideoSpec[] };
export function studioVideoRoutes(map: Map<string, ModelGroupInfo>) {
    const routes = new Map<string, VideoRoute>();
    for (const id of getActiveSdSpecialModels()) {
        const specs: VideoSpec[] = [];
        for (const [resolution, spec] of sdSpecialSpecs(id)) {
            const [sku, min_seconds, max_seconds] = spec.withoutVideo;
            if (map.get(sku)?.group === SD_SPECIAL_GROUP)
                specs.push({ resolution, min_seconds, max_seconds, ratios: wide });
        }
        if (specs.length && !HIDDEN_MODELS.has(id)) routes.set(id, { group: SD_SPECIAL_GROUP, specs });
    }
    for (const [id, { group }] of map) {
        if (HIDDEN_MODELS.has(id)) continue;
        const profile = seedanceProfiles.get(id);
        const wan = wanModel.exec(id);
        if (profile) {
            const specs = profile.resolutions.map((resolution) => ({
                resolution,
                min_seconds: 4,
                max_seconds: profile.maxSeconds,
                ratios: profile.maxSeconds === 4 ? ['16:9'] : wide,
            }));
            routes.set(id, { group, specs });
        } else if (wan) {
            routes.set(id, {
                group,
                specs: [{ resolution: wan[1], min_seconds: 4, max_seconds: 30, ratios: wanRatios }],
            });
        }
    }
    return routes;
}

export function pricedVideoOptions(id: string, route: VideoRoute, raw: unknown) {
    const details = parseCatalogBillingDetails(raw);
    if (!details || details.scheduled_discount) return [];
    const options = [];
    for (const spec of route.specs) {
        const { resolution } = spec;
        if (seedanceProfiles.has(id)) {
            if (details.mode !== 'video_token') continue;
            const cell = details.cells.find((entry) => entry.resolution === resolution && entry.video_input === 'none');
            if (!cell) continue;
            const tokensPerSecond = (pixels[cell.resolution] * 24) / 1024;
            options.push({ ...spec, unit: details.unit, rate: cell.price, tokens_per_second: tokensPerSecond });
        } else if (details.mode === 'media' && details.unit === 'cny_per_second') {
            const rate = details.resolution_prices[resolution] ?? details.default_price;
            if (rate != null) options.push({ ...spec, unit: details.unit, rate });
        }
    }
    return options;
}

const imageUrl = z
    .string()
    .url()
    .refine((value) => {
        if (!URL.canParse(value)) return false;
        const url = new URL(value);
        return (
            url.protocol === 'https:' &&
            !url.username &&
            !url.password &&
            /^[\w.-]+\.[a-z]{2,}$/i.test(url.hostname) &&
            !/\.(?:local|localhost|internal)$/i.test(url.hostname)
        );
    });
const videoRequest = z
    .object({
        model: z.string(),
        prompt: z.string().trim().min(1),
        duration: z.number().int(),
        resolution: z.string(),
        aspect_ratio: z.string().default('16:9'),
        references: z
            .array(z.object({ type: z.literal('image'), role: z.literal('reference'), url: imageUrl }).strict())
            .max(1)
            .optional(),
    })
    .strict();

// Only forward the reference-image mode we quoted. In particular, metadata,
// alternate duration fields and video references must not change billing.
export function studioVideoRequest(body: Record<string, unknown>, options: VideoSpec[]) {
    const parsed = videoRequest.safeParse(body);
    if (!parsed.success) return null;
    const { model, prompt, duration, resolution, aspect_ratio, references } = parsed.data;
    const spec = options.find((item) => item.resolution === resolution);
    if (!spec || !spec.ratios.includes(aspect_ratio) || duration < spec.min_seconds || duration > spec.max_seconds)
        return null;
    if (!seedanceProfiles.has(model)) return parsed.data;
    const url = references?.[0]?.url;
    return {
        model,
        prompt,
        duration,
        resolution,
        ratio: aspect_ratio,
        ...(url ? { content: [{ type: 'image_url', image_url: { url }, role: 'reference_image' }] } : {}),
    };
}
