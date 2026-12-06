import 'server-only';

import { z } from 'zod';
import { getLLmRoutePricingVersion } from './client';

export const LLMROUTE_PRICING_RULES_KEY = 'llmroute_pricing.rules';

const name = z
    .string()
    .min(1)
    .refine((value) => value.trim() === value);
const ratio = z.number().finite().nonnegative();
const modelSchema = z.strictObject({
    ratio: ratio.optional(),
    conditions: z.record(name, ratio).optional(),
});
const tierSchema = z.strictObject({
    require_model: z.boolean().optional(),
    ratio: ratio.optional(),
    models: z.record(name, modelSchema).optional(),
});
const scopeSchema = z.strictObject({
    managed: z.boolean().optional(),
    tiers: z.record(name, tierSchema),
});
const policySchema = z.strictObject({
    version: z.literal(1),
    groups: z.record(name, scopeSchema),
    users: z.record(z.string().regex(/^[1-9]\d*$/), scopeSchema),
});

export type LLmRoutePricingRules = z.infer<typeof policySchema>;
export type LLmRoutePricingScope = z.infer<typeof scopeSchema>;
export type LLmRoutePricingTier = z.infer<typeof tierSchema>;
export type LLmRoutePricingModel = z.infer<typeof modelSchema>;

/** Explicit opt-in must be backed by the running server's supported protocol. */
export async function llmroutePricingEnabled(): Promise<boolean> {
    if (process.env.NEWAPI_LLMROUTE_PRICING_ENABLED !== 'true') return false;
    if ((await getLLmRoutePricingVersion()) !== 1) {
        throw new Error('new-api 尚未支持 LLmRoute 按模型及规格计费，请核对部署版本。');
    }
    return true;
}

/** A missing or invalid policy is a configuration failure, never an empty publication. */
export function parseLLmRoutePricingRules(options: Record<string, unknown>): LLmRoutePricingRules {
    const raw = options[LLMROUTE_PRICING_RULES_KEY];
    let decoded: unknown;
    try {
        decoded = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
        throw new Error('new-api 的 LLmRoute 定价配置无法解析。');
    }
    const parsed = policySchema.safeParse(decoded);
    if (!parsed.success) throw new Error('new-api 的 LLmRoute 定价配置格式无效。');
    return parsed.data;
}

/** Read the explicitly configured ratio in one scope, using the same precedence as new-api. */
export function llmrouteScopeRatio(
    scope: LLmRoutePricingScope | undefined,
    billingGroup: string,
    model: string,
    condition = '',
): number | undefined {
    const tier = scope?.tiers[billingGroup];
    const modelRule = tier?.models?.[model];
    if ((scope?.managed || tier?.require_model) && !modelRule) return undefined;
    if (modelRule?.conditions && Object.hasOwn(modelRule.conditions, condition)) {
        return modelRule.conditions[condition];
    }
    if (modelRule?.ratio !== undefined) return modelRule.ratio;
    if ((scope?.managed || tier?.require_model) && modelRule?.conditions) return undefined;
    return tier?.ratio;
}
