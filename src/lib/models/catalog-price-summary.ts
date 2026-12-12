import type { BrowserTier } from './catalog-browser-types';
import type { TierPricing } from './machine-catalog';
import type { TypeName } from './categorize';
import { isUniformPricingDetails, tieredPricingConditionLabel } from './tiered-pricing-details';
import { timeTokenSummaryTier, videoTokenSummaryCell } from './catalog-pricing-details';
import { videoTokenInputLabel } from '@/lib/admin/pricing-video-token-expression';

export interface CatalogPriceSummary {
    unit: string;
    rates: { label: string; amount: number }[];
    condition: string | null;
    note: string | null;
}

/** Prefer the configured default membership, never a synthetic minimum across groups. */
export function catalogSummaryTier(tiers: BrowserTier[], prices: Record<string, TierPricing | null>) {
    const members = tiers.filter((tier) => Object.hasOwn(prices, tier.key));
    return members.find((tier) => tier.isDefault) ?? members[0];
}

/** Summarize one exact tariff; conditions and units stay attached to the displayed rates. */
export function catalogPriceSummary(price: TierPricing | null, type: TypeName): CatalogPriceSummary | null {
    if (!price) return null;
    const details = price.billing_details;
    if (details?.mode === 'video_token') {
        const cell = videoTokenSummaryCell(details);
        return {
            unit: '元 / 百万 token',
            rates: [{ label: '价格', amount: cell.price }],
            condition: `${details.scheduled_discount ? '常规价 · ' : ''}${cell.resolution} · ${videoTokenInputLabel(cell.video_input)}`,
            note: details.scheduled_discount
                ? '分时优惠与完整规格见详情'
                : details.cells.length > 1
                  ? '其他分辨率和参考视频的价格见详情'
                  : null,
        };
    }
    if (details?.mode === 'media') {
        if (details.reference_video_prices) {
            const comparableResolution = (value: string) => (value.toLowerCase() === '4k' ? '2160p' : value);
            const resolution = Object.keys({ ...details.resolution_prices, ...details.reference_video_prices }).sort(
                (a, b) => comparableResolution(a).localeCompare(comparableResolution(b), 'en', { numeric: true }),
            )[0];
            const without = details.resolution_prices[resolution];
            const withVideo = details.reference_video_prices[resolution];
            const samePrice = without != null && without === withVideo;
            return {
                unit: '元 / 秒',
                rates: [
                    ...(without == null ? [] : [{ label: samePrice ? '价格' : '无参考视频', amount: without }]),
                    ...(withVideo == null || samePrice ? [] : [{ label: '有参考视频', amount: withVideo }]),
                ],
                condition: resolution,
                note: '完整规格价格见详情',
            };
        }
        const unit = { cny_per_image: '元 / 张', cny_per_request: '元 / 次', cny_per_second: '元 / 秒' }[details.unit];
        // Pick a named specification, not the cheapest amount. A default is not a price for every resolution.
        const specification = Object.keys(details.resolution_prices).sort((a, b) =>
            a.localeCompare(b, 'en', { numeric: true }),
        )[0];
        const useDefault = details.default_price !== null;
        const amount = useDefault ? details.default_price : details.resolution_prices[specification];
        if (amount == null) return null;
        return {
            unit,
            rates: [{ label: '价格', amount }],
            condition: `${details.scheduled_discount ? '常规价 · ' : ''}${useDefault ? '默认规格' : specification}`,
            note: details.scheduled_discount
                ? '分时优惠与完整规格见详情'
                : Object.keys(details.resolution_prices).length > (useDefault ? 0 : 1)
                  ? '更多规格价格见详情'
                  : null,
        };
    }
    if (details?.mode === 'component_token') {
        return {
            unit: '元 / 百万 token',
            rates: [
                { label: '文本输入', amount: details.rates.input },
                { label: '输出', amount: details.rates.output },
            ],
            condition: '图片输入另计，完整价格见详情',
            note: details.scheduled_discount ? '分时优惠与完整规格见详情' : null,
        };
    }
    if (details?.mode === 'time_token') {
        const { rates, peak } = timeTokenSummaryTier(details);
        return {
            unit: '元 / 百万 token',
            rates: [
                { label: '输入', amount: rates.input },
                { label: '输出', amount: rates.output },
                ...(rates.audio_input == null ? [] : [{ label: '音频输入', amount: rates.audio_input }]),
            ],
            condition: peak ? '高峰时段' : '优惠时段',
            note: details.scheduled_discount ? '分时优惠与完整规格见详情' : '其他时段价格见详情',
        };
    }
    if (details?.mode === 'tiered_token') {
        const first = details.tiers[0];
        return {
            unit: '元 / 百万 token',
            rates: [
                { label: '输入', amount: first.rates.input },
                { label: '输出', amount: first.rates.output },
                ...(first.rates.audio_input == null ? [] : [{ label: '音频输入', amount: first.rates.audio_input }]),
            ],
            condition: isUniformPricingDetails(details) ? null : tieredPricingConditionLabel(first),
            note: details.scheduled_discount
                ? '分时优惠与完整规格见详情'
                : isUniformPricingDetails(details)
                  ? null
                  : '其他输入长度价格见详情',
        };
    }
    if (price.per_image_cny !== null) {
        return {
            unit: type === 'image-gen' ? '元 / 张' : '元 / 次',
            rates: [{ label: '价格', amount: price.per_image_cny }],
            condition: null,
            note:
                price.input_cny_per_1m !== null || price.output_cny_per_1m !== null
                    ? '另含 token 计费，完整价格见详情'
                    : null,
        };
    }
    const rates = [
        { label: '输入', amount: price.input_cny_per_1m },
        { label: '输出', amount: price.output_cny_per_1m },
    ].filter((row): row is { label: string; amount: number } => row.amount !== null);
    return rates.length ? { unit: '元 / 百万 token', rates, condition: null, note: null } : null;
}
