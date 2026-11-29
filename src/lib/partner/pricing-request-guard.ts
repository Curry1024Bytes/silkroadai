import 'server-only';

import type { Prisma } from '@prisma/client';
import { PartnerPricingError } from './errors';

export async function assertPartnerPriceChangeSafe(tx: Prisma.TransactionClient, tenantId: string) {
    const request = await tx.partnerRequest.findFirst({
        where: {
            tenant_id: tenantId,
            status: { not: 'settled' },
            // Verified task submissions use the billing context saved by new-api.
            NOT: {
                status: 'task',
                task_id: { not: null },
                events: { some: { kind: 'consume' } },
            },
        },
        select: { id: true },
    });
    if (request) throw new PartnerPricingError('代理仍有待核对初始扣款的调用，请稍后再更新模型价格。', 409);
}
