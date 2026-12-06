import 'server-only';
import { getOption, patchLLmRoutePricingScopes } from '@/lib/newapi/client';
import {
    llmroutePricingEnabled,
    LLMROUTE_PRICING_RULES_KEY,
    parseLLmRoutePricingRules,
    type LLmRoutePricingTier,
} from '@/lib/newapi/llmroute-pricing';
import { CustomerPricingError, fingerprint } from './math';

export interface CustomerPolicyTierChange {
    user_id: number;
    public_group: string;
    before: LLmRoutePricingTier | null;
    after: LLmRoutePricingTier | null;
}

export function samePolicyTier(actual: unknown, expected: unknown) {
    return fingerprint(actual ?? null) === fingerprint(expected ?? null);
}

export async function readCustomerPolicyTier(userId: number, publicGroup: string): Promise<LLmRoutePricingTier | null> {
    if (!(await llmroutePricingEnabled()))
        throw new CustomerPricingError('policy_unavailable', '客户专属计费扩展尚未就绪。', 503);
    const rules = parseLLmRoutePricingRules({
        [LLMROUTE_PRICING_RULES_KEY]: await getOption(LLMROUTE_PRICING_RULES_KEY, true),
    });
    const scope = rules.users[String(userId)];
    if (scope?.managed) throw new CustomerPricingError('policy_scope_conflict', '客户已有其他计费权限设置。');
    return scope?.tiers[publicGroup] ?? null;
}

/** Caller holds the shared pricing coordinator. Recovery compares and merges
 * only the owned tier so unrelated partner and personal prices survive. */
export async function writeCustomerPolicyTier(
    change: CustomerPolicyTierChange,
    direction: 'after' | 'before',
    onIntent?: () => Promise<void>,
): Promise<void> {
    if (!(await llmroutePricingEnabled()))
        throw new CustomerPricingError('policy_unavailable', '客户专属计费扩展尚未就绪。', 503);
    const target = change[direction];
    const expected = change[direction === 'after' ? 'before' : 'after'];
    const current = await readCustomerPolicyTier(change.user_id, change.public_group);
    if (samePolicyTier(current, target)) return;
    if (!samePolicyTier(current, expected))
        throw new CustomerPricingError('policy_conflict', '客户计费规则已变化，拒绝覆盖其他修改。');

    await onIntent?.();
    await patchLLmRoutePricingScopes([
        {
            section: 'users',
            key: String(change.user_id),
            field: 'tier',
            tier: change.public_group,
            before: expected,
            after: target,
        },
    ]);
    const checked = await readCustomerPolicyTier(change.user_id, change.public_group);
    if (!samePolicyTier(checked, target))
        throw new CustomerPricingError('policy_unverified', '客户计费规则未通过回读核对。', 502);
}
