import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
});

it.each(['', '1'])('uses platform parity at scale "%s" even with the obsolete market FX setting', async (scale) => {
    vi.stubEnv('NEWAPI_QUOTA_PER_USD', '500000');
    vi.stubEnv('USD_TO_CNY_RATE', scale);
    vi.stubEnv('REAL_USD_TO_CNY_RATE', '7.2');
    vi.resetModules();
    const { quotaToCny, cnyToQuota } = await import('@/lib/newapi/quota-units');
    expect(quotaToCny(500_000)).toBe(1);
    expect(cnyToQuota(100)).toBe(50_000_000);
    for (const quota of [0, 1, -1, 123456, 3500000]) expect(cnyToQuota(quotaToCny(quota))).toBe(quota);
});

it('preserves an explicitly configured technical scale for legacy quota ledgers', async () => {
    vi.stubEnv('NEWAPI_QUOTA_PER_USD', '500000');
    vi.stubEnv('USD_TO_CNY_RATE', '7.2');
    vi.resetModules();
    const { quotaToCny, cnyToQuota } = await import('@/lib/newapi/quota-units');
    expect(quotaToCny(500_000)).toBe(7.2);
    expect(cnyToQuota(7.2)).toBe(500_000);
});
