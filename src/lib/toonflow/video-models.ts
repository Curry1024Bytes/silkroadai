import { z } from 'zod';
import type { ModelGroupInfo } from '@/lib/chat/model-groups';
import { HIDDEN_MODELS } from '@/lib/models/categorize';
import { parseCatalogBillingDetails } from '@/lib/models/catalog-pricing-details';
import { getActiveSdSpecialModels, SD_SPECIAL_GROUP, sdSpecialSpecs } from '@/lib/sd-special-video';

import { builtinProfile, type StudioProfile, type StudioVideo } from './capabilities';

const pixels = { '480p': 854 * 480, '720p': 1280 * 720, '1080p': 1920 * 1080, '4k': 3840 * 2160 };
type VideoSpec = { resolution: string; min_seconds: number; max_seconds: number; ratios: string[] };
export type VideoRoute = { group: string; specs: VideoSpec[]; profile?: StudioVideo };
export function studioVideoRoutes(
    map: Map<string, ModelGroupInfo>,
    profiles?: ReadonlyMap<string, StudioProfile | null>,
) {
    const routes = new Map<string, VideoRoute>();
    const active = getActiveSdSpecialModels();
    for (const id of new Set([...active, ...map.keys()])) {
        if (HIDDEN_MODELS.has(id)) continue;
        const profile = profiles ? profiles.get(id) : builtinProfile(id);
        if (profile?.kind !== 'video') continue;
        const special = active.find((model) => model === id);
        const group = special ? SD_SPECIAL_GROUP : map.get(id)?.group;
        if (!group) continue;
        const specs: VideoSpec[] = [];
        for (const resolution of profile.resolutions) {
            let min_seconds = profile.min;
            let max_seconds = profile.max;
            if (special) {
                const variant = sdSpecialSpecs(special).find(([size]) => size === resolution)?.[1].withoutVideo;
                if (!variant || map.get(variant[0])?.group !== group) continue;
                min_seconds = Math.max(min_seconds, variant[1]);
                max_seconds = Math.min(max_seconds, variant[2]);
            }
            if (min_seconds <= max_seconds)
                specs.push({ resolution, min_seconds, max_seconds, ratios: profile.ratios });
        }
        if (specs.length) routes.set(id, { group, specs, profile });
    }
    return routes;
}

export function pricedVideoOptions(id: string, route: VideoRoute, raw: unknown) {
    const details = parseCatalogBillingDetails(raw);
    if (!details || details.scheduled_discount) return [];
    const options = [];
    for (const spec of route.specs) {
        const { resolution } = spec;
        if ((route.profile ?? builtinProfile(id))?.protocol === 'seedance') {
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

export const referenceUrl = z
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
            .array(
                z.discriminatedUnion('type', [
                    z.object({ type: z.literal('image'), role: z.literal('reference'), url: referenceUrl }).strict(),
                    z.object({ type: z.literal('audio'), role: z.literal('reference'), url: referenceUrl }).strict(),
                ]),
            )
            .max(2)
            .refine((references) => new Set(references.map((reference) => reference.type)).size === references.length)
            .optional(),
    })
    .strict();

// Only forward the reference-image mode we quoted. In particular, metadata,
// alternate duration fields and video references must not change billing.
export function studioVideoRequest(body: Record<string, unknown>, options: VideoSpec[], profile?: StudioVideo) {
    const parsed = videoRequest.safeParse(body);
    if (!parsed.success) return null;
    const { model, prompt, duration, resolution, aspect_ratio, references } = parsed.data;
    const spec = options.find((item) => item.resolution === resolution);
    if (!spec || !spec.ratios.includes(aspect_ratio) || duration < spec.min_seconds || duration > spec.max_seconds)
        return null;
    const selected = profile ?? builtinProfile(model);
    if (
        references?.some(
            (reference) =>
                (reference.type === 'image' && !selected?.reference) ||
                (reference.type === 'audio' && (selected?.kind !== 'video' || !selected.referenceAudio)),
        )
    )
        return null;
    if (selected?.protocol !== 'seedance') return parsed.data;
    const content = references?.map((reference) => {
        if (reference.type === 'image')
            return { type: 'image_url', image_url: { url: reference.url }, role: 'reference_image' };
        return { type: 'audio_url', audio_url: { url: reference.url }, role: 'reference_audio' };
    });
    return {
        model,
        prompt,
        duration,
        resolution,
        ratio: aspect_ratio,
        ...(content?.length ? { content } : {}),
    };
}
