import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGroupFindMany = vi.fn();
const mockModelQuotes = vi.fn();

vi.mock('@/lib/db', () => ({
    prisma: { channelGroup: { findMany: (...a: unknown[]) => mockGroupFindMany(...a) } },
}));
vi.mock('@/lib/partner/model-pricing', () => ({
    loadPartnerModelQuotes: (...a: unknown[]) => mockModelQuotes(...a),
}));
const mockResolveTenant = vi.fn();
vi.mock('@/lib/tenant/resolve', () => ({ resolveTenantByHost: (...args: unknown[]) => mockResolveTenant(...args) }));

import { loadPartnerPriceDisplay, partnerCanSellModel, resolveDisplayTenant } from '@/lib/partner/display-pricing';

const TENANT = '11111111-2222-3333-4444-555555555555';
const PLATFORM = '00000000-0000-0000-0000-000000000001';

beforeEach(() => {
    vi.clearAllMocks();
    mockResolveTenant.mockReset().mockResolvedValue({ id: PLATFORM });
    mockGroupFindMany.mockResolvedValue([
        { key: 'sd-official', newapi_group: 'SD官转' },
        { key: 'sd-cheap', newapi_group: 'SD特惠' },
    ]);
    mockModelQuotes.mockResolvedValue({
        openTiers: new Set(['sd-official']),
        prices: new Map([['flash\u0000sd-official', {}]]),
    });
});

describe('loadPartnerPriceDisplay', () => {
    it('returns null for the platform tenant', async () => {
        expect(await loadPartnerPriceDisplay(PLATFORM)).toBeNull();
        expect(await loadPartnerPriceDisplay(null)).toBeNull();
        expect(mockModelQuotes).not.toHaveBeenCalled();
    });

    it('lists only verified models with published prices, even within an open tier', async () => {
        const display = await loadPartnerPriceDisplay(TENANT);
        expect(display?.openTiers).toEqual(new Set(['sd-official']));
        expect(display?.openGroups).toEqual(new Set(['SD官转']));
        expect(partnerCanSellModel(display!, 'flash', 'sd-official')).toBe(true);
        expect(partnerCanSellModel(display!, 'unpriced', 'sd-official')).toBe(false);
    });

    it('requests owner wholesale quotes when explicitly selected', async () => {
        await loadPartnerPriceDisplay(TENANT, { forOwner: true });
        expect(mockModelQuotes).toHaveBeenCalledWith(TENANT, { forOwner: true });
    });
});

describe('resolveDisplayTenant', () => {
    it('uses the signed-in customer tenant on the platform host', async () => {
        expect(await resolveDisplayTenant(TENANT, 'llmroute.club')).toBe(TENANT);
        expect(await resolveDisplayTenant(null, 'llmroute.club')).toBe(PLATFORM);
    });

    it('prefers the white-label domain over a session from another tenant', async () => {
        mockResolveTenant.mockResolvedValue({ id: TENANT });
        expect(await resolveDisplayTenant(PLATFORM, 'acme.com')).toBe(TENANT);
        expect(await resolveDisplayTenant(null, 'acme.com')).toBe(TENANT);
        expect(mockResolveTenant).toHaveBeenCalledWith('acme.com', true);
    });

    it('propagates a failed domain lookup', async () => {
        mockResolveTenant.mockRejectedValueOnce(new Error('db unavailable'));
        await expect(resolveDisplayTenant(null, 'acme.com')).rejects.toThrow('db unavailable');
    });
});
