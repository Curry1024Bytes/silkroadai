export const IMAGE_RESOLUTIONS = ['1K', '2K', '4K'] as const;
export type ImageResolution = (typeof IMAGE_RESOLUTIONS)[number];
export interface ImageResolutionCell {
    resolution: ImageResolution;
    price: number;
}

// Only the exact per-group formula emitted by new-api is a flat image tariff.
export function groupImagePrice(expression: string | undefined): number | null {
    if (!expression) return null;
    const match = /^tier\("image", fixed\((\d+(?:\.\d{1,4})?)\)\) \* image_count$/.exec(expression);
    const price = Number(match?.[1]);
    return price > 0 && price <= 1_000_000 ? price : null;
}

const SIZE_ALIASES: Record<ImageResolution, readonly string[]> = {
    '1K': ['1K', '1k', '1024x1024'],
    '2K': ['2K', '2k', '2048x2048'],
    '4K': ['4K', '4k', '4096x4096'],
};

export function normalizeImageResolution(raw: unknown): ImageResolution | null {
    if (typeof raw !== 'string') return null;
    return IMAGE_RESOLUTIONS.find((resolution) => SIZE_ALIASES[resolution].includes(raw)) ?? null;
}

/** Match new-api's GroupImageResolution for group-specific GPT image prices. */
export function groupImageResolution(raw: unknown): ImageResolution | null {
    if (raw === undefined || raw === '') return '1K';
    if (typeof raw !== 'string') return null;
    if (raw.trim().toLowerCase() === 'auto') return '1K';
    const alias = normalizeImageResolution(raw);
    if (alias) return alias;
    const match = /^(\d+)x(\d+)$/.exec(raw);
    if (!match) return null;
    const width = Number(match[1]);
    const height = Number(match[2]);
    const long = Math.max(width, height);
    const pixels = width * height;
    if (
        width % 16 ||
        height % 16 ||
        long > 3840 ||
        long > 3 * Math.min(width, height) ||
        pixels < 655_360 ||
        pixels > 8_294_400
    )
        return null;
    if (long <= 1536) return '1K';
    return long <= 2048 ? '2K' : '4K';
}

function condition(resolution: ImageResolution): string {
    return SIZE_ALIASES[resolution].map((alias) => `param("size") == "${alias}"`).join(' || ');
}

// The fixed() price is per returned image. The relay validates the explicit
// size against the selected tier before forwarding.
export function buildImageResolutionExpression(cells: ImageResolutionCell[]): string {
    const prices = new Map(cells.map((cell) => [cell.resolution, cell.price]));
    if (
        cells.length !== IMAGE_RESOLUTIONS.length ||
        !IMAGE_RESOLUTIONS.every((resolution) => {
            const price = prices.get(resolution);
            return price !== undefined && Number.isFinite(price) && price > 0 && price <= 1_000_000;
        })
    )
        throw new Error('必须填写 1K、2K、4K 三档有效的按张价格。');
    const fallback = prices.get('4K')!;
    if (fallback < prices.get('1K')! || fallback < prices.get('2K')!)
        throw new Error('4K 价格须不低于其他规格，作为未识别尺寸的计费上限。');
    return `((${condition('1K')}) ? tier("1K", fixed(${prices.get('1K')})) : (${condition('2K')}) ? tier("2K", fixed(${prices.get('2K')})) : tier("4K", fixed(${fallback}))) * image_count`;
}

export function parseImageResolutionExpression(
    expression: string,
    modelName?: string,
): { cells: ImageResolutionCell[]; fallbackResolution: ImageResolution } {
    const compact = (value: string) =>
        value.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (part) => (part.startsWith('"') ? part : ''));
    const normalized = compact(expression);
    const matches = [...normalized.matchAll(/tier\("([124]K)",fixed\((\d+(?:\.\d+)?(?:e[+-]?\d+)?)\)\)/g)];
    const cells = matches.map((match) => ({
        resolution: match[1] as ImageResolution,
        price: Number(match[2]),
    }));
    try {
        const canonicalAmounts = normalized.replace(
            /fixed\((\d+(?:\.\d+)?(?:e[+-]?\d+)?)\)/g,
            (_, amount: string) => `fixed(${Number(amount)})`,
        );
        if (compact(buildImageResolutionExpression(cells)) === canonicalAmounts)
            return { cells, fallbackResolution: '4K' };
    } catch {
        // Unsupported formulas must not be silently interpreted as editable prices.
    }
    throw new Error(`${modelName ? `${modelName}：` : ''}图片分辨率计费表达式不受支持。`);
}

export function isImageResolutionExpression(expression: unknown): boolean {
    if (typeof expression !== 'string') return false;
    try {
        parseImageResolutionExpression(expression);
        return true;
    } catch {
        return false;
    }
}
