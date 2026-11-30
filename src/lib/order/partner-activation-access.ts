import { getWhiteLabelOverride } from '@/lib/partner-programs';

export async function isPublicPartnerActivationEnabled(
    db?: Parameters<typeof getWhiteLabelOverride>[0],
): Promise<boolean> {
    return (await getWhiteLabelOverride(db)) ?? process.env.PARTNER_ACTIVATION_ENABLED === 'true';
}

export async function canCreatePartnerActivation(userId: string): Promise<boolean> {
    const override = await getWhiteLabelOverride();
    if (override !== undefined) return override;
    return (
        process.env.PARTNER_ACTIVATION_ENABLED === 'true' ||
        (process.env.PARTNER_ACTIVATION_PILOT_USER_IDS ?? '').split(',').some((id) => id.trim() === userId)
    );
}
