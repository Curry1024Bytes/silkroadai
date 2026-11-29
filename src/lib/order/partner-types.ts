export const PARTNER_ACTIVATION_AMOUNT = 2_000;
export const PARTNER_OFFLINE_PAYMENT = 'partner_offline';

export type PartnerOrderType = 'partner_activation' | 'partner_balance';

export const PARTNER_ACTIVATION_OPEN_STATUSES = ['PENDING', 'PAID', 'RECHARGING', 'FAILED'] as const;

export function isPartnerFundingOrder(type: string | null | undefined): type is PartnerOrderType {
    return type === 'partner_activation' || type === 'partner_balance';
}

/** Partner checkout uses the existing redirect and QR payment flows. */
export function supportsPartnerFundingPayment(paymentType: string): boolean {
    return paymentType !== 'stripe';
}
