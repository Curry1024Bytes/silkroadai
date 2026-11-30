import 'server-only';

import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

export const WHITE_LABEL_SETTING = 'PARTNER_ACTIVATION_ENABLED';
export const REFERRAL_SETTING = 'REFERRAL_PROGRAM_ENABLED';
export const REFERRAL_MENU_SETTING = 'REFERRAL_MENU_VISIBLE';
export const GPU_MENU_SETTING = 'GPU_MENU_VISIBLE';

async function getValues(keys: string[]) {
    const rows = await prisma.systemConfig.findMany({
        where: { key: { in: keys } },
        select: { key: true, value: true },
    });
    return new Map(rows.map(({ key, value }) => [key, value]));
}

function readMenuSettings(values: ReadonlyMap<string, string>) {
    return {
        referralMenuVisible: (values.get(REFERRAL_MENU_SETTING) ?? 'true') === 'true',
        gpuMenuVisible: (values.get(GPU_MENU_SETTING) ?? 'true') === 'true',
    };
}

export async function getCustomerMenuSettings() {
    return readMenuSettings(await getValues([REFERRAL_MENU_SETTING, GPU_MENU_SETTING]));
}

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
    const values = await getValues([WHITE_LABEL_SETTING, REFERRAL_SETTING, REFERRAL_MENU_SETTING, GPU_MENU_SETTING]);
    return {
        whiteLabelEnabled: (values.get(WHITE_LABEL_SETTING) ?? process.env.PARTNER_ACTIVATION_ENABLED) === 'true',
        referralEnabled: (values.get(REFERRAL_SETTING) ?? 'true') === 'true',
        ...readMenuSettings(values),
    };
}
