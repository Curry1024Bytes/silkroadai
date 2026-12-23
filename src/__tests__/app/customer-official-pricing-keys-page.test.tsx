import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

const mocks = vi.hoisted(() => ({
    summary: vi.fn(),
    props: vi.fn(),
    options: vi.fn(),
    restrict: vi.fn(),
    tenantId: 'tenant-a',
}));

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/lib/auth/session', () => ({
    getCurrentUser: async () => ({
        id: 'customer-a',
        tenant_id: mocks.tenantId,
        newapi_user_id: 10,
        newapi_access_token: 'customer-auth',
        allowed_tier_keys: [],
    }),
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        partnerApiDomain: { findUnique: async () => null },
        channelGroup: { findMany: async () => [] },
        newApiToken: {
            findMany: async () => [
                {
                    id: 'token-a',
                    key_alias: 'SD Key',
                    newapi_token_value: 'secret-token-value-that-must-stay-masked',
                    newapi_token_id: 1,
                    tier: 'sd',
                    created_at: new Date('2026-11-19T03:00:00Z'),
                    cached_used_quota: 0,
                    cached_used_at: null,
                },
            ],
        },
    },
}));
vi.mock('@/lib/newapi/token-usage', () => ({
    getTokenUsageWithCache: async () => ({ used_quota: 0, last_used_at: null }),
}));
vi.mock('@/lib/newapi/quota-units', () => ({ quotaToCny: (quota: number) => quota / 500000 }));
vi.mock('@/lib/newapi/token-format', () => ({ formatTokenForDisplay: (key: string) => `sk-${key}` }));
vi.mock('@/lib/channel-group', () => ({ restrictGroupsForUser: mocks.restrict }));
vi.mock('@/lib/partner/tiers', () => ({ loadCustomerTierOptions: mocks.options }));
vi.mock('@/lib/partner/group', () => ({
    isPartnerTenant: (tenantId: string | null | undefined) => tenantId?.startsWith('partner-') ?? false,
}));
vi.mock('@/lib/newapi/effective-group-ratios', () => ({
    getVerifiedEffectiveGroupRatios: async () => ({
        ratios: { SD官转: 0.277777777778 },
        listRatios: { SD官转: 1 },
        special: new Set(['SD官转']),
    }),
}));
vi.mock('@/lib/newapi/token-meta', () => ({
    getTokenMetaForCustomer: async () =>
        new Map([[1, { status: 1, unlimited_quota: true, remain_quota: 0, expired_time: -1 }]]),
    expiredTimeToIso: () => null,
}));
vi.mock('@/lib/keys/quota-policy', () => ({ keyQuotaLimitsEnabled: () => false }));
vi.mock('@/lib/auth/customer-provisioning-queue', () => ({ getCustomerProvisioningStatus: async () => null }));
vi.mock('@/lib/customer-pricing/presentation', () => ({ summarizeCustomerOfficialTiers: mocks.summary }));
vi.mock('@/lib/i18n/server', () => ({ getLocale: async () => 'zh' }));
vi.mock('@/app/(authenticated)/keys/keys-list', () => ({
    KeysList: (props: unknown) => {
        mocks.props(props);
        return <div>Keys</div>;
    },
}));
vi.mock('@/app/(authenticated)/keys/keys-snippets-panel', () => ({ KeysSnippetsPanel: () => null }));

import KeysPage from '@/app/(authenticated)/keys/page';

describe('keys page official-price presentation', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.tenantId = 'tenant-a';
        mocks.restrict.mockImplementation((groups) => groups);
        mocks.options.mockResolvedValue({
            groups: [
                { key: 'sd', display_name: 'SD官转', newapi_group: 'SD官转', description: null, is_default: true },
            ],
            configuredKey: null,
        });
        mocks.summary.mockResolvedValue(new Map([['sd', { multiplier: 0.2, model_overrides: 1 }]]));
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    it('attaches the authenticated customer’s official summary to the matching tier and key without presenting the internal ratio', async () => {
        renderToString(await KeysPage());
        expect(mocks.summary).toHaveBeenCalledWith('customer-a');
        const props = mocks.props.mock.calls[0][0];
        expect(props.initialRows[0]).toMatchObject({
            tier: 'sd',
            effective_ratio: null,
            official_pricing: { multiplier: 0.2, model_overrides: 1 },
        });
        expect(props.tiers[0]).toMatchObject({
            key: 'sd',
            ratio: null,
            official_pricing: { multiplier: 0.2, model_overrides: 1 },
        });
        expect(JSON.stringify(props)).not.toContain('secret-token-value-that-must-stay-masked');
    });

    it('preselects the partner default only if it is visible to this customer', async () => {
        const groups = [
            { key: 'sd', display_name: 'SD官转', newapi_group: 'SD官转', description: null, is_default: true },
            { key: 'pro', display_name: '专业', newapi_group: '专业', description: null, is_default: false },
        ];
        mocks.options.mockResolvedValue({ groups, configuredKey: 'pro' });
        renderToString(await KeysPage());
        expect(mocks.props.mock.calls[0][0].defaultTierKey).toBe('pro');
        expect(mocks.props.mock.calls[0][0].tiers.map((tier: { is_default: boolean }) => tier.is_default)).toEqual([
            false,
            true,
        ]);
        mocks.restrict.mockReturnValue([groups[0]]);
        renderToString(await KeysPage());
        expect(mocks.props.mock.calls[1][0].defaultTierKey).toBeNull();
        expect(mocks.props.mock.calls[1][0].tiers).toMatchObject([{ key: 'sd', is_default: false }]);
    });

    it('preserves existing ratio badges when the customer has no official-price rules', async () => {
        mocks.summary.mockResolvedValue(new Map());
        renderToString(await KeysPage());
        const props = mocks.props.mock.calls[0][0];
        expect(props.initialRows[0].effective_ratio).toBe(0.277777777778);
        expect(props.initialRows[0].official_pricing).toBeUndefined();
        expect(props.tiers[0].ratio).toBe(0.277777777778);
    });

    it('uses the partner owner self-use multiplier instead of the linked new-api group ratio', async () => {
        mocks.tenantId = 'partner-tenant-a';
        mocks.options.mockResolvedValue({
            groups: [
                { key: 'sd', display_name: 'SD官转', newapi_group: 'SD官转', description: null, is_default: true },
            ],
            configuredKey: null,
            forOwner: true,
            partnerTenant: true,
            partnerMultipliers: { sd: { multiplier: 0.115, model_specific: false, verified: true } },
        });
        renderToString(await KeysPage());
        const props = mocks.props.mock.calls[0][0];
        expect(props.initialRows[0]).toMatchObject({
            effective_ratio: 0.115,
            official_pricing: undefined,
            self_use_pricing: { multiplier: 0.115, model_specific: false, verified: true },
        });
        expect(props.tiers[0]).toMatchObject({
            ratio: 0.115,
            self_use_pricing: { multiplier: 0.115, model_specific: false, verified: true },
        });
    });

    it('marks owner tiers as model-specific when there is no single ratio to display', async () => {
        mocks.tenantId = 'partner-tenant-a';
        mocks.options.mockResolvedValue({
            groups: [
                { key: 'sd', display_name: 'SD官转', newapi_group: 'SD官转', description: null, is_default: true },
            ],
            configuredKey: null,
            forOwner: true,
            partnerTenant: true,
            partnerMultipliers: { sd: { multiplier: null, model_specific: true, verified: true } },
        });
        renderToString(await KeysPage());
        const props = mocks.props.mock.calls[0][0];
        expect(props.initialRows[0]).toMatchObject({
            effective_ratio: null,
            self_use_pricing: { model_specific: true, verified: true },
        });
        expect(props.tiers[0]).toMatchObject({
            ratio: null,
            self_use_pricing: { model_specific: true, verified: true },
        });
    });

    it('uses the proxy retail quote for customer keys instead of the native new-api ratio', async () => {
        mocks.tenantId = 'partner-tenant-a';
        mocks.options.mockResolvedValue({
            groups: [
                { key: 'sd', display_name: 'SD官转', newapi_group: 'SD官转', description: null, is_default: true },
            ],
            configuredKey: null,
            forOwner: false,
            partnerTenant: true,
            partnerMultipliers: { sd: { multiplier: 0.31, model_specific: false, verified: true } },
        });
        renderToString(await KeysPage());
        const props = mocks.props.mock.calls[0][0];
        expect(props.initialRows[0]).toMatchObject({
            effective_ratio: 0.31,
            official_pricing: undefined,
            self_use_pricing: undefined,
            partner_retail_pricing: { multiplier: 0.31, model_specific: false, verified: true },
        });
        expect(props.tiers[0]).toMatchObject({
            ratio: 0.31,
            partner_retail_pricing: { multiplier: 0.31, model_specific: false, verified: true },
        });
    });

    it('does not fall back to a native ratio when proxy customer pricing cannot be verified', async () => {
        mocks.tenantId = 'partner-tenant-a';
        mocks.options.mockResolvedValue({
            groups: [
                { key: 'sd', display_name: 'SD官转', newapi_group: 'SD官转', description: null, is_default: true },
            ],
            configuredKey: null,
            forOwner: false,
            partnerTenant: true,
            partnerMultipliers: undefined,
        });
        renderToString(await KeysPage());
        const props = mocks.props.mock.calls[0][0];
        expect(props.initialRows[0]).toMatchObject({
            effective_ratio: null,
            partner_retail_pricing: { multiplier: null, model_specific: false, verified: false },
        });
        expect(props.tiers[0]).toMatchObject({
            ratio: null,
            partner_retail_pricing: { verified: false },
        });
    });

    it('marks existing partner keys when partner quote loading fails', async () => {
        mocks.tenantId = 'partner-tenant-a';
        mocks.options.mockRejectedValueOnce(new Error('quote source unavailable'));
        vi.spyOn(console, 'error').mockImplementation(() => {});

        renderToString(await KeysPage());

        const props = mocks.props.mock.calls[0][0];
        expect(props.initialRows[0].partner_pricing_unavailable).toBe(true);
        expect(props.tiers).toEqual([]);
    });

    it('shows a visible verification warning when dedicated pricing cannot be verified, while hiding unverified multipliers', async () => {
        mocks.summary.mockRejectedValue(new Error('unverified pricing'));
        renderToString(await KeysPage());
        const props = mocks.props.mock.calls[0][0];
        expect(props.officialPricingUnavailable).toBe(true);
        expect(props.initialRows[0].effective_ratio).toBeNull();
        expect(props.tiers[0].ratio).toBeNull();
        expect(props.initialRows[0].official_pricing).toBeUndefined();
    });
});
