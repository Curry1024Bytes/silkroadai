import 'server-only';
import { prisma } from '@/lib/db';
import { customerPrice, readBasePrice } from '@/lib/admin/pricing-simple-core';
import type { TierPricing } from '@/lib/models/machine-catalog';
import { loadOfficialContext } from './context';
import {
    compileOfficialPolicyModel,
    compileOfficialRatio,
    CustomerPricingError,
    exactOfficialAmounts,
    roundPrice,
    selectOfficialRule,
} from './math';

type Amounts = ReturnType<typeof customerPrice>;

/** Replace each billed rate with its exact contracted amount, keyed like `flattenBase` cells. */
function withExactAmounts(actual: Amounts, exact: Map<string, number>): Amounts {
    const pick = (key: string): number => {
        const value = exact.get(key);
        if (value === undefined) throw new CustomerPricingError('customer_price_missing', '该模型实际价格无法核对。');
        return value;
    };
    const details = actual.billing_details;
    if (details?.mode === 'video_token')
        return {
            ...actual,
            billing_details: {
                ...details,
                cells: details.cells.map((c) => ({
                    ...c,
                    price: pick(`${c.resolution}·${c.video_input}`),
                })),
            },
        };
    if (details?.mode === 'media' && details.unit === 'cny_per_image' && details.default_price === null) {
        return {
            ...actual,
            billing_details: {
                ...details,
                resolution_prices: Object.fromEntries(
                    Object.keys(details.resolution_prices).map((size) => [size, pick(size.toLowerCase())]),
                ),
            },
        };
    }
    if (actual.per_image_cny !== null) {
        const price = pick('call');
        return {
            ...actual,
            per_image_cny: price,
            billing_details:
                details?.mode === 'media' && details.unit === 'cny_per_image'
                    ? { ...details, default_price: price }
                    : details,
        };
    }
    const result = { ...actual };
    if (actual.input_cny_per_1m !== null) result.input_cny_per_1m = pick('0:input');
    if (actual.output_cny_per_1m !== null) result.output_cny_per_1m = pick('0:output');
    if (details?.mode === 'tiered_token')
        result.billing_details = {
            ...details,
            tiers: details.tiers.map((tier, index) => ({
                ...tier,
                rates: Object.fromEntries(
                    Object.entries(tier.rates).map(([key, value]) => [
                        key,
                        value == null ? value : pick(`${index}:${key}`),
                    ]),
                ) as typeof tier.rates,
            })),
        };
    return result;
}

export async function summarizeCustomerOfficialTiers(
    userId: string,
): Promise<Map<string, { multiplier: number | null; model_overrides: number }>> {
    const rules = await prisma.customerOfficialPriceRule.findMany({ where: { user_id: userId } });
    if (!rules.length) return new Map();
    const context = await loadOfficialContext(userId);
    verifiedQuotes(context);
    const result = new Map<string, { multiplier: number | null; model_overrides: number }>();
    for (const rule of context.rules) {
        if (!context.bindings.some((b) => b.tier_key === rule.tier_key && b.status === 'active'))
            throw new CustomerPricingError('unverified_customer_price', '客户专属价格正在核验，请稍后刷新。');
        const summary = result.get(rule.tier_key) ?? { multiplier: null, model_overrides: 0 };
        if (rule.model_id === null) summary.multiplier = Number(rule.official_multiplier);
        else summary.model_overrides += 1;
        result.set(rule.tier_key, summary);
    }
    return result;
}

/** Actual verified native prices, never a public-price fallback for an unverified personal quote. */
export async function loadCustomerOfficialQuotes(userId: string): Promise<Map<string, TierPricing>> {
    const count = await prisma.customerOfficialPriceRule.count({ where: { user_id: userId } });
    if (!count) return new Map();
    const context = await loadOfficialContext(userId);
    return verifiedQuotes(context);
}

function verifiedQuotes(context: Awaited<ReturnType<typeof loadOfficialContext>>): Map<string, TierPricing> {
    const result = new Map<string, TierPricing>();
    for (const tier of context.tiers) {
        for (const model of tier.models) {
            const policy = context.bindings.find((binding) => binding.tier_key === tier.key)?.billing_mode === 'policy';
            const modelRule = selectOfficialRule(context.rules, tier.key, model.model_id);
            const rule =
                modelRule ??
                (policy
                    ? context.rules.find((r) => r.tier_key === tier.key && r.model_id === model.model_id && r.condition)
                    : null);
            if (!rule) continue;
            if (tier.binding_status !== 'active')
                throw new CustomerPricingError('unverified_customer_price', '客户价格尚未核验完成。');
            const base =
                model.fixed_second || model.component_base
                    ? null
                    : readBasePrice(context.options, model.model_name, tier.public_group);
            if (!base && !model.fixed_second && !model.component_base)
                throw new CustomerPricingError('customer_price_missing', '该模型实际价格无法核对。');
            const expected = policy
                ? compileOfficialPolicyModel(model, context.rules, tier.legacy_multiplier ?? tier.public_ratio)
                : { ratio: compileOfficialRatio(model, rule.official_multiplier) };
            const amounts = new Map<string, number>();
            for (const cell of model.cells) {
                const expectedRatio = expected.conditions?.[cell.key] ?? expected.ratio;
                const billedRatio = model.current_condition_ratios?.[cell.key] ?? model.current_ratio;
                if (
                    expectedRatio === undefined ||
                    Math.abs(expectedRatio - billedRatio) > 1e-12 + Math.abs(expectedRatio) * 1e-12
                )
                    throw new CustomerPricingError('customer_price_drift', '实际扣费倍率与客户专属价格不一致。');
                const cellRule = selectOfficialRule(context.rules, tier.key, model.model_id, cell.key);
                amounts.set(
                    cell.key,
                    cellRule
                        ? exactOfficialAmounts(
                              { ...model, cells: [cell] },
                              cellRule.official_multiplier,
                              billedRatio,
                          ).get(cell.key)!
                        : roundPrice(cell.base_cny * billedRatio),
                );
            }
            const actual: Amounts = model.fixed_second
                ? {
                      input_cny_per_1m: null,
                      output_cny_per_1m: null,
                      per_image_cny: null,
                      billing_details: {
                          version: 1,
                          mode: 'media',
                          unit: 'cny_per_second',
                          default_price: amounts.get('second') ?? null,
                          resolution_prices: {},
                      },
                  }
                : model.component_base
                  ? {
                        input_cny_per_1m: amounts.get('input') ?? null,
                        output_cny_per_1m: amounts.get('output') ?? null,
                        per_image_cny: null,
                        billing_details: {
                            version: 1,
                            mode: 'component_token',
                            unit: 'cny_per_million_tokens',
                            rates: {
                                input: amounts.get('input')!,
                                output: amounts.get('output')!,
                                cache_read: amounts.get('cache_read') ?? null,
                                image_input: amounts.get('image_input')!,
                                image_cache_read: amounts.get('image_cache_read') ?? null,
                            },
                        },
                    }
                  : withExactAmounts(customerPrice(base!, model.current_ratio), amounts);
            result.set(`${model.model_name}\u0000${tier.key}`, {
                input_cny_per_1m: actual.input_cny_per_1m,
                output_cny_per_1m: actual.output_cny_per_1m,
                per_image_cny: actual.per_image_cny,
                ...(actual.billing_details ? { billing_details: actual.billing_details } : {}),
                customer_pricing: {
                    basis: 'official',
                    multiplier: rule.official_multiplier,
                    scope: rule.model_id ? 'model' : 'tier',
                    ...(context.rules.some(
                        (entry) => entry.tier_key === tier.key && entry.model_id === model.model_id && entry.condition,
                    ) && { condition_overrides: true }),
                    public_official_multiplier: model.public_official_multiplier,
                    official_multiplier: rule.official_multiplier,
                },
            });
        }
    }
    return result;
}
