import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    live: vi.fn(),
    channels: vi.fn(),
    write: vi.fn(),
    tenant: vi.fn(),
    markPending: vi.fn(),
    clearPending: vi.fn(),
    unsettled: vi.fn(),
    tasks: vi.fn(),
    prices: vi.fn(),
}));

vi.mock('@/lib/db', () => {
    const tenant = { findUniqueOrThrow: mocks.tenant, update: mocks.markPending, updateMany: mocks.clearPending };
    const partnerRequest = { findFirst: mocks.unsettled, groupBy: mocks.tasks };
    return {
        prisma: {
            tenant,
            partnerRequest,
            $transaction: (work: (tx: unknown) => Promise<unknown>) => work({ tenant, partnerRequest }),
        },
    };
});
vi.mock('@/lib/newapi/client', () => ({
    getSaleRuleOptions: mocks.live,
    listChannelsForCatalogSync: mocks.channels,
    putOption: mocks.write,
}));
vi.mock('@/lib/newapi/user-tier-multiplier', () => ({
    withOptionSyncLock: (work: () => Promise<unknown>) => work(),
    assertOptionSyncWritable: async () => undefined,
    putJsonOptionWithReadback: (args: { key: string; value: string }) => mocks.write(args.key, args.value),
}));
vi.mock('@/lib/partner/model-pricing', () => ({ loadPartnerNativePriceCells: mocks.prices }));

import { resyncPartnerPricing } from '@/lib/partner/pricing-sync';
import { partnerOwnerUserGroup, partnerUserGroup } from '@/lib/partner/group';

const TENANT = '11111111-2222-3333-4444-555555555555';
const CUSTOMER = partnerUserGroup(TENANT);
const OWNER = partnerOwnerUserGroup(TENANT);
const SPECIAL = 'group_ratio_setting.group_special_usable_group';
const MIRROR = 'group_ratio_setting.group_group_ratio';
const ROUTE = {
    groupKey: 'sd-official',
    model: 'flash',
    condition: '480p·none',
    billingGroup: 'pp-flash-480n',
    channelIds: [28],
};
const PUBLIC_CHANNEL = {
    id: 13,
    status: 1,
    type: 61,
    group: 'SD官转',
    models: 'flash,seedance',
    base_url: 'https://seedance.example.test',
    model_mapping: '{"flash":"upstream-flash"}',
    setting: '{"task_plugin_key":"llmroute_seedance"}',
};
const PRIVATE_CHANNEL = {
    ...PUBLIC_CHANNEL,
    id: 28,
    group: ROUTE.billingGroup,
    models: 'flash',
    setting: '{"task_plugin_key":"llmroute_partner_seedance"}',
};

let live: Record<string, string>;

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('PARTNER_NATIVE_BILLING_ROUTES', JSON.stringify([ROUTE]));
    live = {
        GroupRatio: JSON.stringify({ SD官转: 0.1, Claude: 0.12, [ROUTE.billingGroup]: 1 }),
        GroupGroupRatio: JSON.stringify({ vip: { Claude: 0.9 }, [CUSTOMER]: { SD官转: 0.095 } }),
        UserUsableGroups: JSON.stringify({ SD官转: 'SD 官转', Claude: 'Claude' }),
        [SPECIAL]: JSON.stringify({ vip: { '+:Claude': '' } }),
    };
    mocks.live.mockImplementation(async () => ({ ...live }));
    mocks.write.mockImplementation(async (key: string, value: string) => {
        live[key] = value;
    });
    mocks.channels.mockResolvedValue([PUBLIC_CHANNEL, PRIVATE_CHANNEL]);
    mocks.tenant.mockResolvedValue({ partner_price_sync_pending: true });
    mocks.markPending.mockResolvedValue({ price_revision: 7 });
    mocks.clearPending.mockResolvedValue({ count: 1 });
    mocks.unsettled.mockResolvedValue(null);
    mocks.tasks.mockResolvedValue([]);
    mocks.prices.mockResolvedValue([
        {
            ...ROUTE,
            sourceGroup: 'SD官转',
            sourceChannelIds: [13],
            wholesale: 0.08,
            retail: 0.09,
        },
    ]);
});

describe('resyncPartnerPricing', () => {
    it('writes owner wholesale and customer retail to private groups, preserves unrelated rows and verifies both mirrors', async () => {
        live[MIRROR] = live.GroupGroupRatio;
        expect(await resyncPartnerPricing(TENANT)).toBe(true);
        expect(JSON.parse(live.GroupGroupRatio)).toEqual({
            vip: { Claude: 0.9 },
            [CUSTOMER]: { [ROUTE.billingGroup]: 0.09 },
            [OWNER]: { [ROUTE.billingGroup]: 0.08 },
        });
        expect(JSON.parse(live[MIRROR])).toEqual(JSON.parse(live.GroupGroupRatio));
        expect(JSON.parse(live[SPECIAL])).toEqual({
            vip: { '+:Claude': '' },
            [CUSTOMER]: { '-:Claude': '', [`+:${ROUTE.billingGroup}`]: ROUTE.billingGroup },
            [OWNER]: { '-:Claude': '', [`+:${ROUTE.billingGroup}`]: ROUTE.billingGroup },
        });
        expect(mocks.clearPending).toHaveBeenCalledWith({
            where: { id: TENANT, price_revision: 7, partner_price_sync_pending: true },
            data: { partner_price_sync_pending: false },
        });
        expect(mocks.unsettled).toHaveBeenCalledWith({
            where: {
                tenant_id: TENANT,
                status: { not: 'settled' },
                NOT: { status: 'task', task_id: { not: null }, events: { some: { kind: 'consume' } } },
            },
            select: { id: true },
        });
    });

    it('closes a drifted route, including its public-group permission', async () => {
        mocks.channels.mockResolvedValue([
            { id: 13, status: 1, group: 'SD官转', models: 'flash' },
            { id: 23, status: 1, group: ROUTE.billingGroup, models: 'flash' },
        ]);
        await resyncPartnerPricing(TENANT);
        expect(JSON.parse(live.GroupGroupRatio)).toEqual({ vip: { Claude: 0.9 } });
        expect(JSON.parse(live[SPECIAL])[CUSTOMER]).toEqual({ '-:Claude': '', '-:SD官转': '' });
    });

    it.each([
        { setting: PUBLIC_CHANNEL.setting },
        { type: 1 },
        { models: 'flash,seedance' },
        { group: `${ROUTE.billingGroup},SD官转` },
        { model_mapping: '{"flash":"different-upstream"}' },
        { base_url: 'https://different.example.test' },
    ])('closes a video route whose private channel changed %j', async (change) => {
        await resyncPartnerPricing(TENANT);
        mocks.channels.mockResolvedValue([PUBLIC_CHANNEL, { ...PRIVATE_CHANNEL, ...change }]);
        await resyncPartnerPricing(TENANT);
        expect(JSON.parse(live[SPECIAL])[CUSTOMER]).toEqual({ '-:Claude': '', '-:SD官转': '' });
        expect(JSON.parse(live.GroupGroupRatio)).toEqual({ vip: { Claude: 0.9 } });
    });

    it('keeps old task group access for the matching role after prices are removed', async () => {
        const oldOwner = 'pp-owner-older';
        const publicGroup = 'pp-public';
        live.GroupRatio = JSON.stringify({ ...JSON.parse(live.GroupRatio), [oldOwner]: 1, [publicGroup]: 1 });
        live.UserUsableGroups = JSON.stringify({ ...JSON.parse(live.UserUsableGroups), [publicGroup]: 'Public' });
        live.GroupGroupRatio = JSON.stringify({
            vip: { Claude: 0.9 },
            [CUSTOMER]: { [ROUTE.billingGroup]: 0.09 },
            [OWNER]: { [oldOwner]: 0.08 },
        });
        mocks.prices.mockResolvedValue([]);
        mocks.tasks.mockResolvedValueOnce([{ billing_group: ROUTE.billingGroup, owner_call: false }]);
        mocks.tasks.mockResolvedValue([
            { billing_group: ROUTE.billingGroup, owner_call: false },
            { billing_group: oldOwner, owner_call: true },
            { billing_group: 'SD官转', owner_call: true },
            { billing_group: publicGroup, owner_call: true },
            { billing_group: 'pp-deleted', owner_call: true },
        ]);
        await resyncPartnerPricing(TENANT);
        expect(mocks.tasks).toHaveBeenLastCalledWith({
            where: { tenant_id: TENANT, task_id: { not: null } },
            by: ['owner_call', 'billing_group'],
        });
        expect(JSON.parse(live.GroupGroupRatio)).toEqual({ vip: { Claude: 0.9 } });
        const hidden = { '-:Claude': '', '-:SD官转': '', [`-:${publicGroup}`]: '' };
        expect(JSON.parse(live[SPECIAL])[CUSTOMER]).toEqual({
            ...hidden,
            [`+:${ROUTE.billingGroup}`]: ROUTE.billingGroup,
        });
        expect(JSON.parse(live[SPECIAL])[OWNER]).toEqual({ ...hidden, [`+:${oldOwner}`]: oldOwner });
    });

    it('exposes a wholesale-only model exclusively to the owner', async () => {
        mocks.prices.mockResolvedValue([
            {
                ...ROUTE,
                sourceGroup: 'SD官转',
                sourceChannelIds: [13],
                wholesale: 0.08,
                retail: null,
            },
        ]);
        await resyncPartnerPricing(TENANT);
        expect(JSON.parse(live.GroupGroupRatio)).toEqual({
            vip: { Claude: 0.9 },
            [OWNER]: { [ROUTE.billingGroup]: 0.08 },
        });
        expect(JSON.parse(live[SPECIAL])[CUSTOMER]).toEqual({ '-:Claude': '', '-:SD官转': '' });
    });

    it('leaves the partner pending if readback fails and retries the same revision', async () => {
        const before = live.GroupGroupRatio;
        mocks.write.mockImplementation(async (key: string, value: string) => {
            if (key !== SPECIAL) live[key] = value;
        });
        await expect(resyncPartnerPricing(TENANT)).rejects.toMatchObject({ status: 502 });
        expect(live.GroupGroupRatio).toBe(before);
        expect(mocks.clearPending).not.toHaveBeenCalled();
        mocks.write.mockImplementation(async (key: string, value: string) => {
            live[key] = value;
        });
        await expect(resyncPartnerPricing(TENANT)).resolves.toBe(true);
        expect(mocks.clearPending).toHaveBeenCalledTimes(1);
    });

    it('refuses an unsettled call or divergent native option mirrors before writes', async () => {
        mocks.unsettled.mockResolvedValue({ id: 'task' });
        await expect(resyncPartnerPricing(TENANT)).rejects.toMatchObject({ status: 409 });
        mocks.unsettled.mockResolvedValue(null);
        live[MIRROR] = JSON.stringify({ other: { Claude: 1 } });
        await expect(resyncPartnerPricing(TENANT)).rejects.toMatchObject({ status: 409 });
        expect(mocks.write).not.toHaveBeenCalled();
        expect(mocks.clearPending).not.toHaveBeenCalled();
    });

    it('skips republishing an unchanged and active version', async () => {
        await resyncPartnerPricing(TENANT);
        mocks.tenant.mockResolvedValue({ partner_price_sync_pending: false });
        mocks.write.mockClear();
        await expect(resyncPartnerPricing(TENANT)).resolves.toBe(false);
        expect(mocks.write).not.toHaveBeenCalled();
    });
});
