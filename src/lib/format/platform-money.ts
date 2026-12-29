/**
 * $ denotes one platform credit, at parity with one ledger unit. This is not
 * a market FX rate. Payment providers and historical *_cny fields retain
 * their settlement/storage contracts; never convert an amount for display.
 */
export const PLATFORM_MONEY = { currency: 'USD', symbol: '$', rate: 1 } as const;
