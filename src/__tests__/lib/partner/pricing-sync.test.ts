import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    live: vi.fn(),
    channels: vi.fn(),
    write: vi.fn(),
    patchPolicy: vi.fn(),
    tenant: vi.fn(),
    tenants: vi.fn(),
    groupPriced: vi.fn(),
    modelPriced: vi.fn(),
    defaultsPriced: vi.fn(),
    markPending: vi.fn(),
    clearPending: vi.fn(),
    unsettled: vi.fn(),
    tasks: vi.fn(),
    policyVersion: vi.fn(),
    prices: vi.fn(),
}));

vi.mock('@/lib/db', () => {
    const tenant = {
        findUniqueOrThrow: mocks.tenant,
        findMany: mocks.tenants,
        update: mocks.markPending,
        updateMany: mocks.clearPending,
    };
    const partnerRequest = { findFirst: mocks.unsettled, groupBy: mocks.tasks };
    return {
        prisma: {
            tenant,
            partnerGroupPrice: { findMany: mocks.groupPriced },
            partnerModelPrice: { findMany: mocks.modelPriced },
            partnerModelGroupDefault: { findMany: mocks.defaultsPriced },
            partnerRequest,
            $transaction: (work: (tx: unknown) => Promise<unknown>) => work({ tenant, partnerRequest }),
        },
    };
});
vi.mock('@/lib/newapi/client', async (importOriginal) => ({
    NewApiError: (await importOriginal<typeof import('@/lib/newapi/client')>()).NewApiError,
    getSaleRuleOptions: mocks.live,
    listChannelsForCatalogSync: mocks.channels,
    patchLLmRoutePricingScopes: mocks.patchPolicy,
    putOption: mocks.write,
    getLLmRoutePricingVersion: mocks.policyVersion,
}));
vi.mock('@/lib/newapi/user-tier-multiplier', () => ({
    withOptionSyncLock: (work: () => Promise<unknown>) => work(),
    assertOptionSyncWritable: async () => undefined,
    putJsonOptionWithReadback: (args: { key: string; value: string }) => mocks.write(args.key, args.value),
}));
vi.mock('@/lib/partner/model-pricing', () => ({ loadPartnerNativePriceCells: mocks.prices }));

import { reconcilePartnerPricing, resyncPartnerPricing } from '@/lib/partner/pricing-sync';
import { partnerOwnerUserGroup, partnerUserGroup } from '@/lib/partner/group';
import { NewApiError, type LLmRoutePricingScopePatch } from '@/lib/newapi/client';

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
    vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'false');
    mocks.policyVersion.mockResolvedValue(1);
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
    mocks.patchPolicy.mockImplementation(
        async (
            changes: Array<{
                section: 'groups' | 'users';
                key: string;
                field: 'managed' | 'tier';
                tier?: string;
                before: unknown | null;
                after: unknown | null;
            }>,
        ) => {
            const optionKey = 'llmroute_pricing.rules';
            const rules = JSON.parse(live[optionKey] ?? '{"version":1,"groups":{},"users":{}}');
            for (const change of changes) {
                const scope = rules[change.section][change.key] ?? { tiers: {} };
                const current =
                    change.field === 'managed' ? (scope.managed ?? null) : (scope.tiers[change.tier!] ?? null);
                if (
                    JSON.stringify(current) !== JSON.stringify(change.before) &&
                    JSON.stringify(current) !== JSON.stringify(change.after)
                )
                    throw new Error('pricing scope conflict');
                if (JSON.stringify(current) === JSON.stringify(change.after)) continue;
                if (change.field === 'managed') {
                    if (change.after == null) delete scope.managed;
                    else scope.managed = change.after;
                } else if (change.after == null) delete scope.tiers[change.tier!];
                else scope.tiers[change.tier!] = change.after;
                if (!Object.keys(scope.tiers).length && scope.managed == null) delete rules[change.section][change.key];
                else rules[change.section][change.key] = scope;
            }
            live[optionKey] = JSON.stringify(rules);
        },
    );
    mocks.channels.mockResolvedValue([PUBLIC_CHANNEL, PRIVATE_CHANNEL]);
    mocks.tenant.mockResolvedValue({ partner_price_sync_pending: true });
    mocks.tenants.mockResolvedValue([]);
    mocks.groupPriced.mockResolvedValue([]);
    mocks.modelPriced.mockResolvedValue([]);
    mocks.defaultsPriced.mockResolvedValue([]);
    mocks.markPending.mockResolvedValue({ price_revision: 7 });
    mocks.clearPending.mockResolvedValue({ count: 1 });
    mocks.unsettled.mockResolvedValue(null);
    mocks.tasks.mockResolvedValue([]);
    mocks.prices.mockResolvedValue([
        {
            ...ROUTE,
            sourceGroup: 'SD官转',
            sourceChannelIds: [13],
            owner: 0.085,
            retail: 0.09,
        },
    ]);
});

describe('reconcilePartnerPricing', () => {
    it('publishes inherited wholesale owner rates for activated partners without tenant-specific prices', async () => {
        live.GroupGroupRatio = JSON.stringify({ vip: { Claude: 0.9 } });
        mocks.tenant.mockResolvedValue({ partner_price_sync_pending: false });
        mocks.tenants.mockResolvedValue([{ id: TENANT }]);
        mocks.prices.mockResolvedValue([
            { ...ROUTE, sourceGroup: 'SD官转', sourceChannelIds: [13], owner: 0.085, retail: null },
        ]);

        await expect(reconcilePartnerPricing()).resolves.toEqual([TENANT]);

        expect(mocks.tenants).toHaveBeenNthCalledWith(1, {
            where: { OR: [{ partner_owner_id: { not: null } }, { partner_price_sync_pending: true }] },
            select: { id: true },
        });
        expect(mocks.tenants).toHaveBeenNthCalledWith(2, {
            where: { id: { in: [TENANT] } },
            select: { id: true },
        });
        expect(JSON.parse(live.GroupGroupRatio)).toEqual({
            vip: { Claude: 0.9 },
            [OWNER]: { [ROUTE.billingGroup]: 0.085 },
        });
        expect(JSON.parse(live[SPECIAL])[CUSTOMER]).toEqual({ '-:Claude': '', '-:SD官转': '' });
    });
});

describe('resyncPartnerPricing', () => {
    it('makes both partner scopes managed and publishes exact video condition and text ratios on public groups', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        vi.stubEnv('PARTNER_NATIVE_BILLING_ROUTES', '[]');
        const previous = {
            version: 1,
            groups: { vip: { tiers: { Claude: { ratio: 0.9 } } } },
            users: { 99: { tiers: {} } },
        };
        live['llmroute_pricing.rules'] = JSON.stringify(previous);
        mocks.prices.mockResolvedValue([
            { ...ROUTE, sourceGroup: 'SD官转', sourceChannelIds: [13], owner: 0.085, retail: 0.09, policy: true },
            {
                ...ROUTE,
                condition: '720p·video',
                sourceGroup: 'SD官转',
                sourceChannelIds: [13],
                owner: 0.11,
                retail: 0.13,
                policy: true,
            },
            {
                groupKey: 'text',
                model: 'claude',
                condition: '',
                sourceGroup: 'Claude',
                sourceChannelIds: [42],
                owner: 0.12,
                retail: 0.2,
                policy: true,
            },
            {
                groupKey: 'text',
                model: 'sonnet',
                condition: '',
                sourceGroup: 'Claude',
                sourceChannelIds: [42],
                owner: 0.13,
                retail: 0.23,
                policy: true,
            },
        ]);
        mocks.channels.mockResolvedValue([
            PUBLIC_CHANNEL,
            { id: 42, status: 1, group: 'Claude', models: 'claude,sonnet' },
        ]);
        await expect(resyncPartnerPricing(TENANT)).resolves.toBe(true);
        expect(JSON.parse(live['llmroute_pricing.rules'])).toEqual({
            version: 1,
            users: previous.users,
            groups: {
                ...previous.groups,
                [CUSTOMER]: {
                    managed: true,
                    tiers: {
                        SD官转: { models: { flash: { conditions: { '480p·none': 0.09, '720p·video': 0.13 } } } },
                        Claude: { models: { claude: { ratio: 0.2 }, sonnet: { ratio: 0.23 } } },
                    },
                },
                [OWNER]: {
                    managed: true,
                    tiers: {
                        SD官转: { models: { flash: { conditions: { '480p·none': 0.085, '720p·video': 0.11 } } } },
                        Claude: { models: { claude: { ratio: 0.12 }, sonnet: { ratio: 0.13 } } },
                    },
                },
            },
        });
        expect(mocks.patchPolicy).toHaveBeenCalled();
        expect(mocks.write).not.toHaveBeenCalledWith('llmroute_pricing.rules', expect.any(String));
        expect(JSON.parse(live.GroupGroupRatio)).toEqual({ vip: { Claude: 0.9 } });
        expect(mocks.prices).toHaveBeenCalledWith(TENANT, true);
    });

    it('reconciles an inherited model price when the existing group settings are unchanged', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        live['llmroute_pricing.rules'] = JSON.stringify({ version: 1, groups: {}, users: {} });
        mocks.channels.mockResolvedValue([{ id: 42, status: 1, group: 'Claude', models: 'claude,sonnet' }]);
        const existingPrice = {
            groupKey: 'text',
            model: 'claude',
            condition: '',
            sourceGroup: 'Claude',
            sourceChannelIds: [42],
            owner: 0.12,
            retail: 0.2,
            policy: true,
        };
        mocks.prices.mockResolvedValue([existingPrice]);
        await expect(resyncPartnerPricing(TENANT)).resolves.toBe(true);

        mocks.tenant.mockResolvedValue({ partner_price_sync_pending: false });
        mocks.prices.mockResolvedValue([existingPrice, { ...existingPrice, model: 'sonnet' }]);
        mocks.write.mockClear();
        mocks.patchPolicy.mockClear();
        await expect(resyncPartnerPricing(TENANT)).resolves.toBe(true);
        expect(mocks.write).not.toHaveBeenCalled();
        expect(mocks.patchPolicy).toHaveBeenCalledTimes(1);
        const { groups } = JSON.parse(live['llmroute_pricing.rules']);
        expect(groups[CUSTOMER].tiers.Claude.models).toEqual({ claude: { ratio: 0.2 }, sonnet: { ratio: 0.2 } });
        expect(groups[OWNER].tiers.Claude.models).toEqual({ claude: { ratio: 0.12 }, sonnet: { ratio: 0.12 } });

        await expect(resyncPartnerPricing(TENANT)).resolves.toBe(false);
        expect(mocks.patchPolicy).toHaveBeenCalledTimes(1);
    });

    it('writes distinct self-use and customer retail rates, preserves unrelated rows and verifies both mirrors', async () => {
        live[MIRROR] = live.GroupGroupRatio;
        expect(await resyncPartnerPricing(TENANT)).toBe(true);
        expect(JSON.parse(live.GroupGroupRatio)).toEqual({
            vip: { Claude: 0.9 },
            [CUSTOMER]: { [ROUTE.billingGroup]: 0.09 },
            [OWNER]: { [ROUTE.billingGroup]: 0.085 },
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

    it('exposes a self-use-only model exclusively to the owner', async () => {
        mocks.prices.mockResolvedValue([
            {
                ...ROUTE,
                sourceGroup: 'SD官转',
                sourceChannelIds: [13],
                owner: 0.08,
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

    it('bills a shared text cell in its public tier group, with the owner gate fixed at 1', async () => {
        const sharedGroup = 'Claude-Kiro';
        live.GroupRatio = JSON.stringify({
            SD官转: 0.1,
            Claude: 0.12,
            [ROUTE.billingGroup]: 1,
            [sharedGroup]: 0.1,
        });
        live.UserUsableGroups = JSON.stringify({ SD官转: 'SD 官转', Claude: 'Claude' });
        live.GroupGroupRatio = JSON.stringify({ vip: { Claude: 0.9 } });
        mocks.channels.mockResolvedValue([{ id: 42, status: 1, group: sharedGroup, models: 'claude-kiro' }]);
        mocks.prices.mockResolvedValue([
            {
                groupKey: 'kiro99',
                model: 'claude-kiro',
                condition: '',
                shared: true,
                inherited: true,
                sourceGroup: sharedGroup,
                sourceChannelIds: [42],
                owner: 1,
                retail: 0.1,
            },
        ]);
        await resyncPartnerPricing(TENANT);
        expect(JSON.parse(live.GroupGroupRatio)).toEqual({
            vip: { Claude: 0.9 },
            [CUSTOMER]: { [sharedGroup]: 0.1 },
            [OWNER]: { [sharedGroup]: 1 },
        });
        const special = JSON.parse(live[SPECIAL]);
        expect(special[CUSTOMER]).toEqual({
            '-:Claude': '',
            '-:SD官转': '',
            [`+:${sharedGroup}`]: sharedGroup,
        });
        expect(special[OWNER]).toEqual(special[CUSTOMER]);
    });

    it('publishes one customer rate per public group from inherited tier prices and withholds differing overrides', async () => {
        const sharedGroup = 'Claude-Kiro';
        live.GroupRatio = JSON.stringify({ SD官转: 0.1, Claude: 0.12, [sharedGroup]: 0.1 });
        live.UserUsableGroups = JSON.stringify({ SD官转: 'SD 官转', Claude: 'Claude', [sharedGroup]: 'Kiro' });
        live.GroupGroupRatio = JSON.stringify({ vip: { Claude: 0.9 } });
        mocks.channels.mockResolvedValue([{ id: 42, status: 1, group: sharedGroup, models: 'a,b,c' }]);
        const cell = (model: string, retail: number, inherited: boolean) => ({
            groupKey: 'kiro99',
            model,
            condition: '',
            shared: true,
            inherited,
            sourceGroup: sharedGroup,
            sourceChannelIds: [42],
            owner: 1,
            retail,
        });
        mocks.prices.mockResolvedValue([cell('a', 0.2, false), cell('b', 0.13, true), cell('c', 0.13, true)]);
        await resyncPartnerPricing(TENANT);
        expect(JSON.parse(live.GroupGroupRatio)).toMatchObject({ [CUSTOMER]: { [sharedGroup]: 0.13 } });
        expect(JSON.parse(live[SPECIAL])[CUSTOMER]).toEqual({ '-:Claude': '', '-:SD官转': '' });

        mocks.prices.mockResolvedValue([cell('a', 0.2, false), cell('b', 0.13, true), cell('c', 0.14, true)]);
        mocks.tenant.mockResolvedValue({ partner_price_sync_pending: true });
        await resyncPartnerPricing(TENANT);
        expect(JSON.parse(live.GroupGroupRatio)).toEqual({ vip: { Claude: 0.9 }, [OWNER]: { [sharedGroup]: 1 } });
        expect(JSON.parse(live[SPECIAL])[CUSTOMER]).toEqual({
            '-:Claude': '',
            '-:SD官转': '',
            [`-:${sharedGroup}`]: '',
        });
        expect(JSON.parse(live[SPECIAL])[OWNER]).toEqual({ '-:Claude': '', '-:SD官转': '' });

        mocks.prices.mockResolvedValue([cell('a', 0.2, false), cell('b', 0.2, false)]);
        await resyncPartnerPricing(TENANT);
        expect(JSON.parse(live.GroupGroupRatio)).toMatchObject({ [CUSTOMER]: { [sharedGroup]: 0.2 } });
    });

    it('closes a shared cell when no enabled tier channel serves it in the public group', async () => {
        const sharedGroup = 'Claude-Kiro';
        live.GroupRatio = JSON.stringify({ SD官转: 0.1, Claude: 0.12, [sharedGroup]: 0.1 });
        live.UserUsableGroups = JSON.stringify({ SD官转: 'SD 官转', Claude: 'Claude', [sharedGroup]: 'Kiro' });
        live.GroupGroupRatio = JSON.stringify({ vip: { Claude: 0.9 } });
        mocks.channels.mockResolvedValue([{ id: 42, status: 1, group: sharedGroup, models: 'other-model' }]);
        mocks.prices.mockResolvedValue([
            {
                groupKey: 'kiro99',
                model: 'claude-kiro',
                condition: '',
                shared: true,
                inherited: true,
                sourceGroup: sharedGroup,
                sourceChannelIds: [42],
                owner: 1,
                retail: 0.1,
            },
        ]);
        await resyncPartnerPricing(TENANT);
        expect(JSON.parse(live.GroupGroupRatio)).toEqual({ vip: { Claude: 0.9 } });
        const hidden = { '-:Claude': '', '-:SD官转': '', [`-:${sharedGroup}`]: '' };
        expect(JSON.parse(live[SPECIAL])[CUSTOMER]).toEqual(hidden);
        expect(JSON.parse(live[SPECIAL])[OWNER]).toEqual(hidden);
    });

    it('preserves concurrent pricing rules on a rejected scope patch and reconciles using fresh before values', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        const optionKey = 'llmroute_pricing.rules';
        live[optionKey] = JSON.stringify({ version: 1, groups: {}, users: {} });
        mocks.tenants.mockResolvedValue([{ id: TENANT }]);
        const conflict = new NewApiError(
            409,
            'PATCH /api/option/llmroute_pricing/scopes',
            { code: 'LLMROUTE_PRICING_SCOPE_CONFLICT' },
            'pricing scope changed',
        );
        const competingTier = { models: { flash: { conditions: { [ROUTE.condition]: 0.08 } } } };
        mocks.patchPolicy.mockImplementationOnce(async () => {
            live[optionKey] = JSON.stringify({
                version: 1,
                groups: { [CUSTOMER]: { managed: true, tiers: { SD官转: competingTier } } },
                users: { 99: { tiers: { Claude: { ratio: 0.5 } } } },
            });
            throw conflict;
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            await expect(reconcilePartnerPricing()).resolves.toEqual([]);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('下轮重新对账'), expect.anything());
            expect(mocks.patchPolicy).toHaveBeenCalledTimes(1);
            expect(mocks.clearPending).not.toHaveBeenCalled();
            expect(JSON.parse(live[optionKey]).groups[CUSTOMER].tiers.SD官转).toEqual(competingTier);

            await expect(reconcilePartnerPricing()).resolves.toEqual([TENANT]);
            expect(mocks.patchPolicy).toHaveBeenCalledTimes(2);
            expect(mocks.patchPolicy.mock.calls[1][0]).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        section: 'groups',
                        key: CUSTOMER,
                        tier: 'SD官转',
                        before: competingTier,
                    }),
                ]),
            );
            const saved = JSON.parse(live[optionKey]);
            expect(saved.groups[CUSTOMER].tiers.SD官转.models.flash.conditions[ROUTE.condition]).toBe(0.09);
            expect(saved.users[99].tiers.Claude.ratio).toBe(0.5);
            expect(mocks.clearPending).toHaveBeenCalledTimes(1);
        } finally {
            warn.mockRestore();
        }
    });

    it('compensates a scope patch when the server committed but its response was lost', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        const optionKey = 'llmroute_pricing.rules';
        const original = { version: 1, groups: {}, users: { 99: { tiers: { Claude: { ratio: 0.5 } } } } };
        live[optionKey] = JSON.stringify(original);
        const patch = mocks.patchPolicy.getMockImplementation()!;
        mocks.patchPolicy.mockImplementationOnce(async (changes: LLmRoutePricingScopePatch[]) => {
            await patch(changes, 30_000);
            throw new NewApiError(504, 'PATCH /api/option/llmroute_pricing/scopes', null, 'request timed out');
        });
        await expect(resyncPartnerPricing(TENANT)).rejects.toMatchObject({ status: 504 });
        expect(mocks.patchPolicy).toHaveBeenCalledTimes(2);
        const changes = mocks.patchPolicy.mock.calls[0][0] as LLmRoutePricingScopePatch[];
        expect(mocks.patchPolicy.mock.calls[1][0]).toEqual(
            changes.map((change) => ({ ...change, before: change.after, after: change.before })),
        );
        expect(JSON.parse(live[optionKey])).toEqual(original);
        expect(mocks.clearPending).not.toHaveBeenCalled();
        await expect(resyncPartnerPricing(TENANT)).resolves.toBe(true);
        expect(mocks.clearPending).toHaveBeenCalledTimes(1);
    });

    it('keeps the concurrent scope change when compensation conflicts after a lost response', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        const optionKey = 'llmroute_pricing.rules';
        live[optionKey] = JSON.stringify({ version: 1, groups: {}, users: {} });
        const patch = mocks.patchPolicy.getMockImplementation()!;
        const conflict = new NewApiError(
            409,
            'PATCH /api/option/llmroute_pricing/scopes',
            { code: 'LLMROUTE_PRICING_SCOPE_CONFLICT' },
            'pricing scope changed',
        );
        mocks.patchPolicy.mockImplementationOnce(async (changes: LLmRoutePricingScopePatch[]) => {
            await patch(changes, 30_000);
            const rules = JSON.parse(live[optionKey]);
            rules.groups[CUSTOMER].tiers.SD官转.models.flash.conditions[ROUTE.condition] = 0.11;
            live[optionKey] = JSON.stringify(rules);
            throw new NewApiError(504, 'PATCH /api/option/llmroute_pricing/scopes', null, 'request timed out');
        });
        mocks.patchPolicy.mockRejectedValueOnce(conflict);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            await expect(resyncPartnerPricing(TENANT)).rejects.toMatchObject({ status: 504 });
            expect(mocks.patchPolicy).toHaveBeenCalledTimes(2);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('保留当前规则'), expect.anything());
            expect(
                JSON.parse(live[optionKey]).groups[CUSTOMER].tiers.SD官转.models.flash.conditions[ROUTE.condition],
            ).toBe(0.11);
            expect(mocks.clearPending).not.toHaveBeenCalled();
            await expect(resyncPartnerPricing(TENANT)).resolves.toBe(true);
            expect(
                JSON.parse(live[optionKey]).groups[CUSTOMER].tiers.SD官转.models.flash.conditions[ROUTE.condition],
            ).toBe(0.09);
            expect(mocks.clearPending).toHaveBeenCalledTimes(1);
        } finally {
            warn.mockRestore();
        }
    });

    it('preserves a concurrently edited legacy option when compensating a rejected policy write', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        live['llmroute_pricing.rules'] = JSON.stringify({ version: 1, groups: {}, users: {} });
        mocks.patchPolicy.mockImplementationOnce(async () => {
            const special = JSON.parse(live[SPECIAL]);
            special.vip['-:SD官转'] = '';
            live[SPECIAL] = JSON.stringify(special);
            throw new NewApiError(
                409,
                'PATCH /api/option/llmroute_pricing/scopes',
                { code: 'LLMROUTE_PRICING_SCOPE_CONFLICT' },
                'pricing scope changed',
            );
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            await expect(resyncPartnerPricing(TENANT)).rejects.toMatchObject({ status: 409 });
            expect(JSON.parse(live[SPECIAL]).vip['-:SD官转']).toBe('');
            expect(warn).toHaveBeenCalledWith(
                expect.stringContaining('保留当前配置'),
                expect.objectContaining({ option: SPECIAL }),
            );
            expect(mocks.clearPending).not.toHaveBeenCalled();
            await expect(resyncPartnerPricing(TENANT)).resolves.toBe(true);
            expect(JSON.parse(live[SPECIAL]).vip['-:SD官转']).toBe('');
        } finally {
            warn.mockRestore();
        }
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
