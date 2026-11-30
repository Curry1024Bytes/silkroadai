import 'server-only';

import { cache } from 'react';
import { prisma } from '@/lib/db';
import { PARTNER_ACTIVATION_OPEN_STATUSES } from './partner-types';

/** Find the application that a customer can resume from their menu. */
export const findOpenPartnerActivation = cache((userId: string) =>
    prisma.order.findFirst({
        where: {
            user_id: userId,
            orderType: 'partner_activation',
            status: { in: [...PARTNER_ACTIVATION_OPEN_STATUSES] },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, status: true, paymentType: true, qrCode: true, payUrl: true, paidAt: true },
    }),
);
