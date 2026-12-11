import 'server-only';

import type { Prisma } from '@prisma/client';
import { platformMediaPublicationContext } from './platform-media-lock';
import { PricingPublishError } from './pricing-publish-lock';

interface Scope {
    tiers: readonly string[];
    modelIds?: readonly string[];
    units?: readonly string[];
}

/** Existing reference and legacy price editors remain writable until a unified
 * pricing rule takes ownership. Check inside the shared pricing transaction. */
export async function assertLegacyMediaPricingWritable(tx: Prisma.TransactionClient, scope: Scope) {
    if (platformMediaPublicationContext() || !scope.tiers.length) return;
    const [groupRule, modelRule] = await Promise.all([
        tx.platformMediaPricingGroupRule.findFirst({
            where: { tier: { in: [...scope.tiers] }, ...(scope.units && { unit: { in: [...scope.units] } }) },
            select: { tier: true },
        }),
        tx.platformMediaPricingRule.findFirst({
            where: { tier: { in: [...scope.tiers] }, ...(scope.modelIds && { model_id: { in: [...scope.modelIds] } }) },
            select: { model_id: true },
        }),
    ]);
    if (groupRule || modelRule)
        throw new PricingPublishError(
            'pricing_classified_managed',
            '该模型或分组已由统一定价管理，请在「统一定价」中修改采购价或售价。',
        );
}
