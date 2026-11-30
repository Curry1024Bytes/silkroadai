import 'server-only';

import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

export const WHITE_LABEL_SETTING = 'PARTNER_ACTIVATION_ENABLED';
export const REFERRAL_SETTING = 'REFERRAL_PROGRAM_ENABLED';

export async function getWhiteLabelOverride(db: Pick<Prisma.TransactionClient, 'systemConfig'> = prisma) {
    const row = await db.systemConfig.findUnique({
        where: { key: WHITE_LABEL_SETTING },
        select: { value: true },
    });
    return row ? row.value === 'true' : undefined;
}

export async function isReferralProgramEnabled(): Promise<boolean> {
    const row = await prisma.systemConfig.findUnique({
        where: { key: REFERRAL_SETTING },
        select: { value: true },
    });
    return !row || row.value === 'true';
}

export async function getPartnerProgramSettings() {
    const rows = await prisma.systemConfig.findMany({
        where: { key: { in: [WHITE_LABEL_SETTING, REFERRAL_SETTING] } },
        select: { key: true, value: true },
    });
    const values = new Map(rows.map(({ key, value }) => [key, value]));
    return {
        whiteLabelEnabled: (values.get(WHITE_LABEL_SETTING) ?? process.env.PARTNER_ACTIVATION_ENABLED) === 'true',
        referralEnabled: (values.get(REFERRAL_SETTING) ?? 'true') === 'true',
    };
}
