import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    live: vi.fn(),
    channels: vi.fn(),
    perUser: vi.fn(),
    policyVersion: vi.fn(),
}));

vi.mock('@/lib/newapi/client', () => ({
    getSaleRuleOptions: mocks.live,
    listChannelsForCatalogSync: mocks.channels,
    listGroupUserRatios: mocks.perUser,
    getLLmRoutePricingVersion: mocks.policyVersion,
}));
vi.mock('@/lib/newapi/catalog-sync-advanced', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/newapi/catalog-sync-advanced')>()),
    AIGAS_TASK_PLUGIN_KEY: 'llmroute_partner_aigas',
}));

import {
    ensurePartnerNativeRoute,
    PARTNER_OWNER_SHARED_GROUP_RATIO,
    partnerPolicyRouteMatches,
} from '@/lib/partner/native-route';
import { partnerOwnerUserGroup, partnerUserGroup } from '@/lib/partner/group';
import type { PartnerModelPriceQuote } from '@/lib/partner/model-pricing';

const TENANT = '11111111-2222-3333-4444-555555555555';
const CUSTOMER = partnerUserGroup(TENANT);
const OWNER = partnerOwnerUserGroup(TENANT);
const GROUP = 'Claude-Kiro';
const MODEL = 'claude-kiro';
const SPECIAL = 'group_ratio_setting.group_special_usable_group';
const MIRROR = 'group_ratio_setting.group_group_ratio';

function quote(overrides: Partial<PartnerModelPriceQuote> = {}): PartnerModelPriceQuote {
    return {
        groupKey: 'kiro99',
        billingGroup: GROUP,
        model: MODEL,
        condition: '',
        basis: 'native',
        shared: true,
        wholesaleRatio: 0.1,
        retailRatio: 0.1,
        nativeRetailGroupRatio: 0.1,
        nativeWholesaleGroupRatio: 0.1,
        publicGroupRatio: 0.1,
        channelIds: [42],
        officialRateCny: null,
        nativeBaseRateCny: null,
        basePrices: [],
        ...overrides,
    };
}

const CHANNEL = { id: 42, status: 1, group: GROUP, models: MODEL };

let live: Record<string, string>;

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'false');
    mocks.policyVersion.mockResolvedValue(1);
    live = {
        GroupRatio: JSON.stringify({ [GROUP]: 0.1 }),
        GroupGroupRatio: JSON.stringify({ [CUSTOMER]: { [GROUP]: 0.1 } }),
        UserUsableGroups: JSON.stringify({ [GROUP]: 'Kiro' }),
        [SPECIAL]: JSON.stringify({}),
    };
    mocks.live.mockImplementation(async () => ({ ...live }));
    mocks.channels.mockResolvedValue([CHANNEL]);
    mocks.perUser.mockResolvedValue([]);
});

async function verify(args: { quote?: PartnerModelPriceQuote; forOwner?: boolean; userGroup?: string }) {
    return ensurePartnerNativeRoute({
        tenantId: TENANT,
        quote: args.quote ?? quote(),
        newapiUserId: 77,
        newapiUserGroup: args.userGroup ?? (args.forOwner ? OWNER : CUSTOMER),
        forOwner: args.forOwner ?? false,
    });
}

describe('ensurePartnerNativeRoute shared public-group billing', () => {
    it('accepts a customer quote whose public group row matches the tier retail and a tier channel serves it', async () => {
        await expect(verify({})).resolves.toEqual({ billingGroup: GROUP });
        expect(mocks.perUser).toHaveBeenCalledWith(GROUP);
    });

    it('accepts the owner quote with the constant gate ratio instead of a per-model row', async () => {
        live.GroupGroupRatio = JSON.stringify({ [OWNER]: { [GROUP]: PARTNER_OWNER_SHARED_GROUP_RATIO } });
        await expect(
            verify({
                forOwner: true,
                quote: quote({ nativeRetailGroupRatio: PARTNER_OWNER_SHARED_GROUP_RATIO }),
            }),
        ).resolves.toEqual({ billingGroup: GROUP });
    });

    it.each([
        ['row missing', {}],
        ['row mismatched', { [CUSTOMER]: { [GROUP]: 0.11 } }],
    ])('refuses when the published row is %s', async (_label, rows) => {
        live.GroupGroupRatio = JSON.stringify(rows);
        await expect(verify({})).rejects.toMatchObject({ status: 503 });
    });

    it('refuses when the owner row is not exactly the gate ratio', async () => {
        live.GroupGroupRatio = JSON.stringify({ [OWNER]: { [GROUP]: 0.08 } });
        await expect(
            verify({
                forOwner: true,
                quote: quote({ nativeRetailGroupRatio: PARTNER_OWNER_SHARED_GROUP_RATIO }),
            }),
        ).rejects.toMatchObject({ status: 503 });
        await expect(
            verify({
                forOwner: true,
                quote: quote({ nativeRetailGroupRatio: 0.08, retailRatio: 0.08 }),
            }),
        ).rejects.toMatchObject({ status: 503 });
    });

    it('refuses a hidden group even when the ratio row matches', async () => {
        live[SPECIAL] = JSON.stringify({ [CUSTOMER]: { [`-:${GROUP}`]: '' } });
        await expect(verify({})).rejects.toMatchObject({ status: 503 });
    });

    it('refuses a per-user ratio row that would override the partner row', async () => {
        mocks.perUser.mockResolvedValue([{ user_id: 77, ratio: 5 }]);
        await expect(verify({})).rejects.toMatchObject({ status: 503 });
    });

    it.each([
        ['no enabled channel', [{ ...CHANNEL, status: 2 }]],
        ['channel not in group', [{ ...CHANNEL, group: 'other' }]],
        ['channel does not serve the model', [{ ...CHANNEL, models: 'other-model' }]],
    ])('refuses when %s', async (_label, channels) => {
        mocks.channels.mockResolvedValue(channels);
        await expect(verify({})).rejects.toMatchObject({ status: 503 });
    });

    it('refuses when the group has no positive new-api base ratio', async () => {
        live.GroupRatio = JSON.stringify({ [GROUP]: 0 });
        await expect(verify({})).rejects.toMatchObject({ status: 503 });
        live.GroupRatio = JSON.stringify({});
        await expect(verify({})).rejects.toMatchObject({ status: 503 });
    });

    it('refuses when the dotted ratio mirror disagrees or the user group is not the partner identity', async () => {
        live[MIRROR] = JSON.stringify({ [CUSTOMER]: { [GROUP]: 0.2 } });
        await expect(verify({})).rejects.toMatchObject({ status: 503 });
        live[MIRROR] = live.GroupGroupRatio;
        await expect(verify({ userGroup: 'vip' })).rejects.toMatchObject({ status: 503 });
    });

    it('refuses when the customer quote carries a non-positive retail ratio', async () => {
        await expect(verify({ quote: quote({ nativeRetailGroupRatio: 0 }) })).rejects.toMatchObject({ status: 503 });
    });
});

describe('model policy authorization', () => {
    it('requires exact published model ratio and rejects direct-customer overrides or channel drift', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        const rules = {
            version: 1,
            groups: {
                [CUSTOMER]: { managed: true, tiers: { [GROUP]: { models: { [MODEL]: { ratio: 0.1 } } } } },
            },
            users: {},
        };
        const setRules = () => {
            live['llmroute_pricing.rules'] = JSON.stringify(rules);
        };
        setRules();
        const policy = quote({ policy: true, shared: false });
        await expect(verify({ quote: policy })).resolves.toEqual({ billingGroup: GROUP });
        await expect(verify({ quote: { ...policy, nativeRetailGroupRatio: 0.12 } })).rejects.toMatchObject({
            status: 503,
        });
        Object.assign(rules.users, { 77: { tiers: { [GROUP]: { ratio: 0.11 } } } });
        setRules();
        await expect(verify({ quote: policy })).rejects.toMatchObject({ status: 503 });
        delete (rules.users as Record<string, unknown>)['77'];
        setRules();
        mocks.channels.mockResolvedValue([CHANNEL, { ...CHANNEL, id: 191 }]);
        await expect(verify({ quote: policy })).rejects.toMatchObject({ status: 503 });
    });
});

it('requires the matching plugin for a published audio route', () => {
    const model = 'seed-audio-1.5';
    const matches = (plugin: string) =>
        partnerPolicyRouteMatches({
            group: GROUP,
            model,
            condition: '',
            channelIds: [42],
            groupRatio: { [GROUP]: 1 },
            channels: [{ ...CHANNEL, type: 61, models: model, setting: JSON.stringify({ task_plugin_key: plugin }) }],
        });
    expect(matches('aigas-audio')).toBe(true);
    expect(matches('aigas-seedance')).toBe(false);
});
