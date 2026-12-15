import { z } from 'zod';
import { parseCatalogBillingDetails } from '@/lib/models/catalog-pricing-details';
import { imageOptions, type StudioImage } from './capabilities';
import { referenceUrl } from './video-models';

export function audioRate(raw: unknown) {
    const details = parseCatalogBillingDetails(raw);
    if (details?.mode === 'media' && details.unit === 'cny_per_request' && !details.scheduled_discount)
        return details.default_price;
    return null;
}
const audioRequest = z.strictObject({
    model: z.string(),
    prompt: z.string().trim().min(1),
    references: z
        .array(z.strictObject({ type: z.literal('audio'), role: z.literal('reference'), url: referenceUrl }))
        .max(1)
        .optional(),
});
export function studioAudioRequest(body: unknown, reference: boolean) {
    const parsed = audioRequest.safeParse(body);
    if (!parsed.success || (!reference && parsed.data.references?.length)) return null;
    return parsed.data;
}
const imageRequest = z.strictObject({
    model: z.string(),
    prompt: z.string().optional(),
    size: z.string().optional(),
    quality: z.string().optional(),
    n: z.literal(1).optional(),
    response_format: z.literal('b64_json').optional(),
    output_format: z.enum(['webp', 'png', 'jpeg']).optional(),
    images: z
        .array(z.strictObject({ image_url: z.string().min(1) }))
        .length(1)
        .optional(),
});
export function studioImageRequest(body: unknown, profile: StudioImage, edit: boolean) {
    const parsed = imageRequest.safeParse(body);
    if (!parsed.success || edit !== !!parsed.data.images || (edit && !profile.reference)) return null;
    const allowed = Object.values(imageOptions(profile).sizes).flatMap((ratios) => Object.values(ratios));
    const size = parsed.data.size ?? allowed[0];
    const quality = parsed.data.quality ?? profile.qualities[0];
    if (!allowed.includes(size) || !profile.qualities.some((value) => value === quality)) return null;
    return { ...parsed.data, size, quality, response_format: 'b64_json', n: 1 };
}
