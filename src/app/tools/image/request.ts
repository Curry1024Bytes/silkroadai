export type ImageMode = 'text' | 'edit';

// These public model names encode an exact pixel size in the Portal's Images API.
export function fixedImageSize(model: string): string | null {
    const tier = /^gpt-image-2-([124])[kK]$/.exec(model)?.[1];
    if (tier === '1') return '1024x1024';
    if (tier === '2') return '2048x2048';
    if (tier === '4') return '3840x2160';
    return null;
}

// Both public Seedream models accept size tiers or pixel dimensions.
export function isSeedreamImageModel(model: string): boolean {
    return /^seedream-5-0-(?:pro|flash)$/i.test(model);
}

export function buildImageBody(
    model: string,
    mode: ImageMode,
    prompt: string,
    aspect: string,
    size: string,
    n: number,
    image: string,
): string {
    const body: Record<string, unknown> = { model, prompt };
    if (!fixedImageSize(model)) {
        // GPT image's explicit size determines its aspect ratio.
        if (
            aspect &&
            aspect !== 'auto' &&
            !isSeedreamImageModel(model) &&
            !(model.toLowerCase().includes('gpt-image') && size)
        ) {
            body.aspect_ratio = aspect;
        }
        if (size) body.size = size;
    }
    if (n > 1) body.n = n;
    if (mode === 'edit' && image) body.image = image;
    return JSON.stringify(body, null, 2);
}

function hasImageReference(value: unknown): boolean {
    if (typeof value === 'string') return value.trim() !== '';
    if (Array.isArray(value)) return value.some(hasImageReference);
    if (!value || typeof value !== 'object') return false;
    const ref = value as Record<string, unknown>;
    return [ref.image_url, ref.file_id, ref.url].some(hasImageReference);
}

export function getImageEndpoint(body: Record<string, unknown>, mode: string | null): 'edits' | 'generations' | null {
    const fields = ['image', 'images', 'image_url'];
    if (fields.some((field) => hasImageReference(body[field]))) return 'edits';
    // An explicit edit must never fall through to a paid generation without its reference.
    if (mode === 'edit' || fields.some((field) => Object.hasOwn(body, field))) return null;
    return 'generations';
}
