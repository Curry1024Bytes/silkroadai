export function isPublicPartnerActivationEnabled(): boolean {
    return process.env.PARTNER_ACTIVATION_ENABLED === 'true';
}

export function canCreatePartnerActivation(userId: string): boolean {
    if (isPublicPartnerActivationEnabled()) return true;
    return (process.env.PARTNER_ACTIVATION_PILOT_USER_IDS ?? '').split(',').some((id) => id.trim() === userId);
}
