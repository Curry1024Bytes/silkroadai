export const CHANNEL_GROUP_BILLING_UNITS = ['token', 'image', 'second', 'call'] as const;

export type ChannelGroupBillingUnit = (typeof CHANNEL_GROUP_BILLING_UNITS)[number];
export type NullableChannelGroupBillingUnit = ChannelGroupBillingUnit | null;

export function parseChannelGroupBillingUnit(value: unknown): NullableChannelGroupBillingUnit {
    return typeof value === 'string' && CHANNEL_GROUP_BILLING_UNITS.some((unit) => unit === value)
        ? (value as ChannelGroupBillingUnit)
        : null;
}

export function channelGroupBillingUnitLabel(unit: NullableChannelGroupBillingUnit, en = false): string {
    if (unit === 'token') return 'Token';
    if (unit === 'image') return en ? 'Per image' : '按张';
    if (unit === 'second') return en ? 'Per second' : '按秒';
    if (unit === 'call') return en ? 'Per request' : '按次';
    return en ? 'Not set' : '未设置';
}
