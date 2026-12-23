import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockTenantFindUnique, mockListEnabledGroups, mockLoadQuotes, mockGetDefaultChannelGroup } = vi.hoisted(() => ({
    mockTenantFindUnique: vi.fn(),
    mockListEnabledGroups: vi.fn(),
    mockLoadQuotes: vi.fn(),
    mockGetDefaultChannelGroup: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
    prisma: { tenant: { findUnique: (...args: unknown[]) => mockTenantFindUnique(...args) } },
}));
vi.mock('@/lib/channel-group', () => ({
    getDefaultChannelGroup: (...args: unknown[]) => mockGetDefaultChannelGroup(...args),
    listEnabledChannelGroups: (...args: unknown[]) => mockListEnabledGroups(...args),
}));
vi.mock('@/lib/partner/model-pricing', () => ({
    loadPartnerModelQuotes: (...args: unknown[]) => mockLoadQuotes(...args),
}));

import {
    getDefaultCustomerTierGroup,
    resolveCustomerDefaultTierGroup,
    summarizePartnerTierMultipliers,
} from '@/lib/partner/tiers';
import type { TierPricing } from '@/lib/models/machine-catalog';

const PARTNER_ID = '11111111-2222-4333-8444-555555555555';
const GROUPS = [
    { key: 'premium', is_default: true, newapi_group: 'premium-group' },
    { key: 'economy', is_default: false, newapi_group: 'economy-group' },
];

function partnerQuotes(openTiers: string[]) {
    return {
        prices: new Map<string, TierPricing>(),
        ratios: new Map<string, number>(),
        configured: new Set<string>(),
        openTiers: new Set(openTiers),
    };
}

beforeEach(() => {
    vi.clearAllMocks();
    mockTenantFindUnique.mockResolvedValue({ partner_owner_id: null, partner_default_tier_key: 'economy' });
    mockListEnabledGroups.mockResolvedValue(GROUPS);
    mockLoadQuotes.mockResolvedValue(partnerQuotes(['premium', 'economy']));
    mockGetDefaultChannelGroup.mockResolvedValue(GROUPS[0]);
});

describe('partner-scoped default tier', () => {
    it('uses the partner configured tier, without changing the platform default', async () => {
        await expect(getDefaultCustomerTierGroup(PARTNER_ID)).resolves.toEqual(GROUPS[1]);
        expect(mockTenantFindUnique).toHaveBeenCalledWith({
            where: { id: PARTNER_ID },
            select: { partner_owner_id: true, partner_default_tier_key: true },
        });
        expect(mockGetDefaultChannelGroup).not.toHaveBeenCalled();
    });

    it('keeps defaults distinct for two partners and the platform', async () => {
        mockTenantFindUnique.mockImplementation(({ where }) => ({
            partner_owner_id: null,
            partner_default_tier_key: where.id === PARTNER_ID ? 'economy' : 'premium',
        }));
        const groups = await Promise.all(
            [PARTNER_ID, 'partner-b', null, '00000000-0000-0000-0000-000000000001'].map(getDefaultCustomerTierGroup),
        );
        expect(groups.map((group) => group?.key)).toEqual(['economy', 'premium', 'premium', 'premium']);
        expect(mockTenantFindUnique).toHaveBeenCalledTimes(2);
        expect(mockGetDefaultChannelGroup).toHaveBeenCalledTimes(2);
    });

    it('only falls back to the first sellable tier in automatic mode', async () => {
        mockTenantFindUnique.mockResolvedValue({ partner_default_tier_key: null });
        mockLoadQuotes.mockResolvedValue(partnerQuotes(['economy']));
        await expect(getDefaultCustomerTierGroup(PARTNER_ID)).resolves.toEqual(GROUPS[1]);
    });

    it('fails closed when a configured tier is no longer sellable', async () => {
        mockTenantFindUnique.mockResolvedValue({ partner_default_tier_key: 'retired' });
        mockLoadQuotes.mockResolvedValue(partnerQuotes(['premium']));
        await expect(getDefaultCustomerTierGroup(PARTNER_ID)).resolves.toBeUndefined();
    });

    it('preserves automatic fallback behavior only when no partner override is configured', async () => {
        mockTenantFindUnique.mockResolvedValue({ partner_default_tier_key: null });
        expect(resolveCustomerDefaultTierGroup(GROUPS, null)).toBe(GROUPS[0]);
        await expect(getDefaultCustomerTierGroup(PARTNER_ID)).resolves.toEqual(GROUPS[0]);
    });

    it('does not select an arbitrary tier if an explicit setting is stale', () => {
        expect(resolveCustomerDefaultTierGroup(GROUPS, 'retired')).toBeUndefined();
    });
});

describe('partner tier multiplier summaries', () => {
    const price: TierPricing = {
        input_cny_per_1m: 1,
        output_cny_per_1m: 2,
        per_image_cny: null,
    };

    function quotes(ratios: number[]) {
        const prices = new Map<string, TierPricing>();
        const ratioMap = new Map<string, number>();
        ratios.forEach((ratio, index) => {
            const key = `model-${index}\u0000premium`;
            prices.set(key, price);
            ratioMap.set(key, ratio);
        });
        return { prices, ratios: ratioMap, configured: new Set<string>(), openTiers: new Set(['premium']) };
    }

    it('returns one verified multiplier when all model quotes match', () => {
        expect(summarizePartnerTierMultipliers(quotes([0.31, 0.31]))).toEqual({
            premium: { multiplier: 0.31, model_specific: false, verified: true },
        });
    });

    it('marks a tier model-specific when verified model ratios differ', () => {
        expect(summarizePartnerTierMultipliers(quotes([0.31, 0.42]))).toEqual({
            premium: { multiplier: null, model_specific: true, verified: true },
        });
    });
});
