/** Categories follow the actual billing formula, independently of provider or catalog group. */
export const PRICING_CATEGORIES = ['text', 'video_token', 'second', 'image', 'call', 'component_token'] as const;
export type PricingCategory = (typeof PRICING_CATEGORIES)[number];

const labels: Record<PricingCategory, { zh: string; en: string }> = {
    text: { zh: '文本模型', en: 'Text models' },
    video_token: { zh: '视频按 Token', en: 'Video by token' },
    second: { zh: '视频按秒', en: 'Video by second' },
    image: { zh: '图片按张', en: 'Images' },
    call: { zh: '按次计费', en: 'Per request' },
    component_token: { zh: '多项 Token', en: 'Component tokens' },
};

export function pricingCategoryLabel(category: PricingCategory, en: boolean) {
    return labels[category][en ? 'en' : 'zh'];
}

export function pricingCategoryForUnit(
    unit: 'million_tokens' | 'second' | 'image' | 'call' | undefined,
    isComponentToken = false,
): PricingCategory {
    if (unit === 'million_tokens') return 'video_token';
    if (unit === 'second' || unit === 'image' || unit === 'call') return unit;
    return isComponentToken ? 'component_token' : 'text';
}
