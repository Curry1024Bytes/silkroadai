import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockListChannels = vi.fn();
const mockGetOption = vi.fn();
const mockListEnabledChannelGroups = vi.fn();
const mockPartnerQuotes = vi.fn();
const mockFindTenant = vi.fn();

vi.mock('@/lib/newapi/client', () => ({
    listChannels: (...a: unknown[]) => mockListChannels(...a),
    getOption: (...a: unknown[]) => mockGetOption(...a),
}));
vi.mock('@/lib/channel-group', () => ({
    listEnabledChannelGroups: (...a: unknown[]) => mockListEnabledChannelGroups(...a),
}));
vi.mock('@/lib/partner/model-pricing', () => ({
    loadPartnerModelQuotes: (...a: unknown[]) => mockPartnerQuotes(...a),
}));
vi.mock('@/lib/db', () => ({
    prisma: { tenant: { findUnique: (...args: unknown[]) => mockFindTenant(...args) } },
}));

import { _resetModelGroupCacheForTest, getModelGroupMap, resolveModelGroup } from '@/lib/chat/model-groups';

const PARTNER = '11111111-2222-3333-4444-555555555555';

beforeEach(() => {
    vi.clearAllMocks();
    _resetModelGroupCacheForTest();
    mockListChannels.mockResolvedValue([{ status: 1, group: 'SD官转,SD特惠', models: 'model-a,model-b' }]);
    mockGetOption.mockResolvedValue(JSON.stringify({ SD官转: 0.1, SD特惠: 0.08 }));
    mockListEnabledChannelGroups.mockResolvedValue([
        { key: 'sd-official', newapi_group: 'SD官转', is_default: true },
        { key: 'sd-cheap', newapi_group: 'SD特惠', is_default: false },
    ]);
    mockFindTenant.mockResolvedValue({ status: 'active', partner_owner_id: 'owner' });
    mockPartnerQuotes.mockResolvedValue({ prices: new Map(), ratios: new Map() });
});

describe('chat model group map', () => {
    it('platform customers pick the cheapest priced group', async () => {
        const map = await getModelGroupMap(null);
        const info = map.get('model-a');
        expect(info?.group).toBe('SD特惠');
        expect(info?.ratio).toBe(0.08);
        expect(info?.multiplier).toBeCloseTo(0.8);
    });

    it('offers all authorized Studio tariffs without changing Chat defaults or leaking partner prices', async () => {
        const main = await getModelGroupMap(null, 'user', 'studio');
        expect(main.get('model-a')?.choices?.map((choice) => choice.group)).toEqual(['SD官转', 'SD特惠']);
        mockPartnerQuotes.mockResolvedValue({
            prices: new Map([
                ['model-a\u0000sd-official', {}],
                ['model-a\u0000sd-cheap', {}],
                ['model-b\u0000sd-cheap', {}],
            ]),
            ratios: new Map(),
        });
        const partner = await getModelGroupMap(PARTNER, 'user', 'studio');
        expect(partner.get('model-a')?.choices?.map((choice) => choice.group)).toEqual(['SD官转', 'SD特惠']);
        expect(partner.get('model-b')?.choices?.map((choice) => choice.group)).toEqual(['SD特惠']);
        expect((await getModelGroupMap(null)).get('model-a')?.choices).toBeUndefined();
    });

    it.each(['user', 'owner'])('distinguishes a Studio quote outage from no offers for a partner %s', async (user) => {
        mockPartnerQuotes.mockRejectedValueOnce(new Error('quotes unavailable'));
        await expect(getModelGroupMap(PARTNER, user, 'studio')).rejects.toThrow('quotes unavailable');
        expect(await getModelGroupMap(PARTNER, user, 'studio')).toEqual(new Map());

        mockPartnerQuotes.mockResolvedValue({
            prices: new Map([['model-a\u0000sd-cheap', {}]]),
            ratios: new Map(),
        });
        const recovered = await getModelGroupMap(PARTNER, user, 'studio');
        expect(mockPartnerQuotes).toHaveBeenLastCalledWith(PARTNER, { forOwner: user === 'owner' });
        expect([...recovered.keys()]).toEqual(['model-a']);
        expect(recovered.get('model-a')?.choices?.map((choice) => choice.group)).toEqual(['SD特惠']);
    });

    it('returns an empty Studio catalog for an inactive partner without loading prices', async () => {
        mockFindTenant.mockResolvedValueOnce({ status: 'disabled', partner_owner_id: 'owner' });
        expect(await getModelGroupMap(PARTNER, 'user', 'studio')).toEqual(new Map());
        expect(mockPartnerQuotes).not.toHaveBeenCalled();
    });

    it('only routes models with a verified partner price at that tier', async () => {
        mockPartnerQuotes.mockResolvedValue({
            prices: new Map([
                ['model-a\u0000sd-official', {}],
                ['model-a\u0000sd-cheap', {}],
            ]),
            ratios: new Map([
                ['model-a\u0000sd-official', 0.09],
                ['model-a\u0000sd-cheap', 0.1],
            ]),
        });
        const map = await getModelGroupMap(PARTNER);
        expect(map.get('model-a')).toEqual({ group: 'SD官转', ratio: 0.09 });
        expect(map.has('model-b')).toBe(false);
        expect(mockPartnerQuotes).toHaveBeenCalledWith(PARTNER, { forOwner: false });
    });

    it('uses the wholesale quote for the owner and omits scalar prices for conditional models', async () => {
        mockPartnerQuotes.mockResolvedValue({
            prices: new Map([
                ['model-a\u0000sd-official', {}],
                ['model-b\u0000sd-cheap', {}],
            ]),
            ratios: new Map([['model-a\u0000sd-official', 0.06]]),
        });
        const map = await getModelGroupMap(PARTNER, 'owner');
        expect(map.get('model-a')).toEqual({ group: 'SD官转', ratio: 0.06 });
        expect(map.get('model-b')).toEqual({ group: 'SD特惠', ratio: undefined });
        expect(mockPartnerQuotes).toHaveBeenCalledWith(PARTNER, { forOwner: true });
    });

    it('partner customers with nothing open get an empty map instead of a platform-price fallback', async () => {
        expect((await getModelGroupMap(PARTNER)).size).toBe(0);
        expect(await resolveModelGroup('model-a', PARTNER)).toBeNull();
    });

    it('platform callers never load partner display data', async () => {
        await getModelGroupMap(null);
        expect(mockPartnerQuotes).not.toHaveBeenCalled();
    });
});
