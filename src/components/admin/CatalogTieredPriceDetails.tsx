import {
    formatTieredPrice,
    isUniformPricingDetails,
    tieredPricingConditionLabel,
} from '@/lib/models/tiered-pricing-details';
import { catalogRequestMultiplierLines, parseCatalogBillingDetails } from '@/lib/models/catalog-pricing-details';
import CatalogMediaPriceDetails from '@/components/CatalogMediaPriceDetails';

/** The same verified tariff is retained in both the current catalog and its history. */
export default function CatalogTieredPriceDetails({
    raw,
    en,
    expanded = false,
}: {
    raw: unknown;
    en: boolean;
    expanded?: boolean;
}) {
    let details;
    try {
        details = parseCatalogBillingDetails(raw);
    } catch {
        return <p className="mt-1 text-xs text-amber-600">{en ? 'Prices need review' : '价格待核对'}</p>;
    }
    if (!details) return null;
    if (details.mode !== 'tiered_token') return <CatalogMediaPriceDetails details={details} en={en} />;
    const uniform = isUniformPricingDetails(details);
    const rates = (
        <div className="max-w-xl text-xs">
            <p className="my-2">
                {uniform
                    ? en
                        ? 'Rates in CNY / million tokens, at any input length.'
                        : '单位：元／百万 token。所有输入长度均使用同一组单价。'
                    : en
                      ? 'Rates in CNY / million tokens. Full input length selects one tier for the whole request.'
                      : '单位：元／百万 token。按完整输入长度选档，整次请求使用该档价格。'}
            </p>
            {catalogRequestMultiplierLines(details, en).map((line) => (
                <p key={line} className="my-2 text-amber-700">
                    {line}
                </p>
            ))}
            <div className="space-y-2">
                {details.tiers.map((tier) => (
                    <div key={tier.name} className="rounded border border-slate-400/30 p-2">
                        <p className="font-medium">{tieredPricingConditionLabel(tier, en)}</p>
                        <dl className="mt-1 grid grid-cols-2 gap-x-4 gap-y-1 wrap-anywhere">
                            {(
                                [
                                    ['input', en ? 'Input' : '输入'],
                                    ['output', en ? 'Output' : '输出'],
                                    ['cache_read', en ? 'Cache read' : '缓存读取'],
                                    ['cache_write', en ? 'Cache write' : '缓存写入'],
                                    ['cache_write_1h', en ? 'Cache write · 1h' : '缓存写入 · 1 小时'],
                                    ['cache_write_12h', en ? 'Cache write · 12h' : '缓存写入 · 12 小时'],
                                    ['audio_input', en ? 'Audio input' : '音频输入'],
                                ] as const
                            ).flatMap(([key, label]) => {
                                const value = tier.rates[key];
                                if (value == null) return [];
                                return [
                                    <dt key={`${key}-label`}>{label}</dt>,
                                    <dd key={key}>¥{formatTieredPrice(value)}</dd>,
                                ];
                            })}
                        </dl>
                    </div>
                ))}
            </div>
        </div>
    );
    if (expanded) return rates;
    return (
        <details className="mt-2 max-w-xl text-xs">
            <summary className="cursor-pointer font-medium text-emerald-600">
                {uniform
                    ? en
                        ? 'Uniform prices · view rates'
                        : '统一单价 · 查看价格'
                    : en
                      ? 'Tiered prices · view all rates'
                      : '阶梯价 · 查看完整价格'}
            </summary>
            {rates}
        </details>
    );
}
