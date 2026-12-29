import { z } from 'zod';
import {
    isSdSpecialPublicModel,
    sdSpecialPublicModelForSku,
    sdSpecialSpecs,
    supportsSdSpecialReferenceAudio,
} from '@/lib/sd-special-video';
import { categorizeByType, HIDDEN_MODELS } from '@/lib/models/categorize';

export const resolutions = ['480p', '720p', '1080p', '4k'] as const;
export const videoRatios = ['16:9', '9:16', '4:3', '1:1', '3:4'] as const;
export const imageSizes = ['1K', '2K', '4K', '1024x1024', '2048x2048', '3840x2160'] as const;
export const imageRatios = ['1:1', '3:2', '2:3', '16:9', '9:16'] as const;
export const qualities = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const dimensions: Record<string, Record<string, string>> = {
    '1K': { '1:1': '1024x1024', '3:2': '1536x1024', '2:3': '1024x1536', '16:9': '1280x720', '9:16': '720x1280' },
    '2K': { '1:1': '2048x2048', '3:2': '1920x1280', '2:3': '1280x1920', '16:9': '2048x1152', '9:16': '1152x2048' },
    '4K': { '1:1': '2880x2880', '3:2': '3456x2304', '2:3': '2304x3456', '16:9': '3840x2160', '9:16': '2160x3840' },
    '1024x1024': { '1:1': '1024x1024' },
    '2048x2048': { '1:1': '2048x2048' },
    '3840x2160': { '16:9': '3840x2160' },
};
function choices<T extends readonly [string, ...string[]]>(options: T) {
    return z
        .array(z.enum(options))
        .min(1)
        .max(options.length)
        .refine((items) => new Set(items).size === items.length);
}
const seconds = z.number().int().min(1).max(120);
const video = z
    .strictObject({
        kind: z.literal('video'),
        protocol: z.enum(['seconds', 'seedance']),
        reference: z.boolean(),
        referenceAudio: z.boolean().default(false),
        audio: z.union([z.boolean(), z.literal('optional')]).optional(),
        resolutions: choices(resolutions),
        ratios: choices(videoRatios),
        min: seconds,
        max: seconds,
    })
    .refine((value) => value.min <= value.max);
const image = z
    .strictObject({
        kind: z.literal('image'),
        protocol: z.literal('images'),
        reference: z.boolean(),
        sizes: choices(imageSizes),
        ratios: choices(imageRatios),
        qualities: choices(qualities),
    })
    .refine((value) => value.sizes.every((size) => value.ratios.every((ratio) => dimensions[size][ratio])));
const audio = z.strictObject({ kind: z.literal('audio'), protocol: z.literal('audio'), reference: z.boolean() });
export const profileSchema = z.discriminatedUnion('kind', [video, image, audio]);
export type StudioProfile = z.infer<typeof profileSchema>;
export type StudioVideo = z.infer<typeof video>;
export type StudioImage = z.infer<typeof image>;
const templatePrefix = z
    .string()
    .trim()
    .min(4)
    .max(100)
    .regex(/^[\p{L}\d_.-]+[-_.]$/u);
export const policySchema = z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('auto') }),
    z.strictObject({ mode: z.literal('off'), profile: profileSchema.optional(), prefix: templatePrefix.optional() }),
    z.strictObject({ mode: z.literal('custom'), profile: profileSchema, prefix: templatePrefix.optional() }),
]);
export type StudioPolicy = z.infer<typeof policySchema>;
export interface StudioEntry {
    slug: string;
    skus: string[];
    groups: string[];
    policy: StudioPolicy;
    revision: number;
    automatic: StudioProfile | null;
    profile: StudioProfile | null;
    inherited?: string;
    enabled: boolean;
    suggested: StudioProfile['kind'] | null;
}
export function publicStudioId(slug: string) {
    return sdSpecialPublicModelForSku(slug) ?? slug;
}
export function imageOptions(profile: StudioImage) {
    const sizes = Object.fromEntries(
        profile.sizes.map((size) => [
            size,
            Object.fromEntries(profile.ratios.map((ratio) => [ratio, dimensions[size][ratio]])),
        ]),
    );
    return { sizes, qualities: profile.qualities, reference: profile.reference };
}
export function defaultProfile(kind: StudioProfile['kind']): StudioProfile {
    if (kind === 'image')
        return {
            kind,
            protocol: 'images',
            sizes: ['1K', '2K', '4K'],
            ratios: [...imageRatios],
            qualities: ['low', 'medium', 'high'],
            reference: true,
        };
    if (kind === 'audio') return { kind, protocol: 'audio', reference: true };
    return {
        kind,
        protocol: 'seconds',
        reference: true,
        referenceAudio: false,
        resolutions: ['480p', '720p'],
        ratios: ['16:9', '9:16'],
        min: 4,
        max: 15,
    };
}
const seedanceProfiles = new Map<string, [StudioVideo['resolutions'], number]>([
    ['doubao-seedance-2-5-260628', [['480p', '720p', '1080p'], 30]],
    ['doubao-seedance-2-0-260128', [[...resolutions], 15]],
    ['doubao-seedance-2-0-fast-260128', [['480p', '720p'], 15]],
    ['doubao-seedance-2-0-mini-260615', [['480p', '720p'], 15]],
    ['doubao-seedance-flash-261101', [['480p', '720p'], 4]],
]);
export function builtinProfile(id: string): StudioProfile | null {
    if (HIDDEN_MODELS.has(id)) return null;
    if (id === 'seed-audio-1.5') return defaultProfile('audio');
    if (['gpt-image-2', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst'].includes(id)) {
        const result = defaultProfile('image') as StudioImage;
        if (id.startsWith('gpt-image-2.5-')) result.qualities = [...qualities];
        return result;
    }
    const fixed = /^gpt-image-2-([124])k$/.exec(id);
    if (fixed) {
        const size = fixed[1] === '4' ? '3840x2160' : fixed[1] === '2' ? '2048x2048' : '1024x1024';
        return {
            ...(defaultProfile('image') as StudioImage),
            sizes: [size],
            ratios: [fixed[1] === '4' ? '16:9' : '1:1'],
        };
    }
    const base = defaultProfile('video') as StudioVideo;
    if (isSdSpecialPublicModel(id)) {
        const specs = sdSpecialSpecs(id);
        if (!specs.length) return null;
        return {
            ...base,
            // These two public model IDs have successful production tasks with
            // reference audio in the SD video acceptance record.
            referenceAudio: supportsSdSpecialReferenceAudio(id),
            // sd-2.5-flash has a directly verified playable audio track. This
            // is fixed-output audio, so the Toonflow switch must not be exposed.
            ...(id === 'sd-2.5-flash' ? { audio: true } : {}),
            resolutions: specs.map(([res]) => res),
            min: Math.min(...specs.map(([, spec]) => spec.withoutVideo[1])),
            max: Math.max(...specs.map(([, spec]) => spec.withoutVideo[2])),
        };
    }
    const seedance = seedanceProfiles.get(id);
    if (seedance)
        return {
            ...base,
            protocol: 'seedance',
            resolutions: seedance[0],
            max: seedance[1],
            ratios: seedance[1] === 4 ? ['16:9'] : base.ratios,
        };
    const wan = /^wan3\.0-(480p|720p|1080p)(?:-prime)?-官方版$/.exec(id);
    if (wan)
        return {
            ...base,
            resolutions: [wan[1] as StudioVideo['resolutions'][number]],
            max: 30,
            ratios: ['16:9', '4:3', '1:1', '3:4', '9:16'],
        };
    return null;
}
export function suggestedKind(id: string): StudioProfile['kind'] | null {
    const kind = categorizeByType(id);
    if (kind === 'image-gen' || /^(nano-banana|gpt-image-)/i.test(id)) return 'image';
    if (kind === 'audio' || /(?:^|[-_.])(speech|audio)(?:[-_.]|$)/i.test(id)) return 'audio';
    if (kind === 'video' || /^(sd-|wan[.0-9-])/i.test(id)) return 'video';
    return null;
}
function subset(items: string[], allowed: string[]) {
    return items.every((item) => allowed.includes(item));
}
export function fitsProfile(request: StudioProfile, limit: StudioProfile | null) {
    if (!limit) return true;
    if (request.protocol !== limit.protocol || (request.reference && !limit.reference)) return false;
    if (
        request.kind === 'video' &&
        limit.kind === 'video' &&
        request.audio !== undefined &&
        request.audio !== limit.audio
    )
        return false;
    if (request.kind === 'video' && limit.kind === 'video')
        return (
            subset(request.resolutions, limit.resolutions) &&
            subset(request.ratios, limit.ratios) &&
            (!request.referenceAudio || limit.referenceAudio) &&
            request.min >= limit.min &&
            request.max <= limit.max
        );
    if (request.kind === 'image' && limit.kind === 'image')
        return (
            subset(request.sizes, limit.sizes) &&
            subset(request.ratios, limit.ratios) &&
            subset(request.qualities, limit.qualities)
        );
    return request.kind === 'audio' && limit.kind === 'audio';
}
