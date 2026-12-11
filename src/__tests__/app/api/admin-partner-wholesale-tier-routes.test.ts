import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { PartnerPricingSyncPendingError } from '@/lib/partner/errors';

const mockResolveAdmin = vi.fn();
const mockTenantFindUnique = vi.fn();
const mockTenantFindUniqueOrThrow = vi.fn();
const mockTenantCount = vi.fn();
const mockListTemplate = vi.fn();
const mockSaveTemplate = vi.fn();
const mockUpdateTier = vi.fn();

vi.mock('@/lib/admin/auth', () => ({ resolveAdmin: (...args: unknown[]) => mockResolveAdmin(...args) }));
vi.mock('@/lib/admin-auth', () => ({
    unauthorizedResponse: () => NextResponse.json({ error: 'unauthorized' }, { status: 401 }),
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        tenant: {
            findUnique: (...args: unknown[]) => mockTenantFindUnique(...args),
            findUniqueOrThrow: (...args: unknown[]) => mockTenantFindUniqueOrThrow(...args),
            count: (...args: unknown[]) => mockTenantCount(...args),
        },
    },
}));
vi.mock('@/lib/partner/model-pricing', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/partner/model-pricing')>()),
    listPartnerWholesaleTemplate: (...args: unknown[]) => mockListTemplate(...args),
    savePartnerWholesaleTemplate: (...args: unknown[]) => mockSaveTemplate(...args),
    updatePartnerWholesaleTier: (...args: unknown[]) => mockUpdateTier(...args),
}));

import { GET as GET_TEMPLATE, PUT as PUT_TEMPLATE } from '@/app/api/admin/partner-wholesale-templates/[tier]/route';
import { PUT as PUT_TIER } from '@/app/api/admin/tenants/[id]/partner-wholesale-tier/route';

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const PLATFORM_ID = '00000000-0000-0000-0000-000000000001';
const SUPERADMIN = { role: 'superadmin', tenant_id: null, user: null, viaBreakGlass: false };
const partnerContext = (id = TENANT_ID) => ({ params: Promise.resolve({ id }) });
const templateContext = (tier = 'A') => ({ params: Promise.resolve({ tier }) });

function request(method: string, url: string, body?: unknown) {
    return new NextRequest(url, {
        method,
        ...(body !== undefined && {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        }),
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    mockResolveAdmin.mockResolvedValue(SUPERADMIN);
    mockTenantFindUnique.mockResolvedValue({
        id: TENANT_ID,
        partner_owner_id: 'owner-id',
        partner_wholesale_tier: 'A',
        partner_price_sync_pending: false,
    });
    mockTenantFindUniqueOrThrow.mockResolvedValue({ partner_wholesale_tier: 'B', partner_price_sync_pending: false });
    mockTenantCount.mockResolvedValue(0);
    mockListTemplate.mockResolvedValue({ prices: [], group_defaults: [], group_purchase_markups: [] });
});

describe('shared wholesale template admin route', () => {
    it('requires superadmin and validates the tier path', async () => {
        mockResolveAdmin.mockResolvedValue(null);
        expect(
            (
                await GET_TEMPLATE(
                    request('GET', 'https://example.test/api/admin/partner-wholesale-templates/A'),
                    templateContext('A'),
                )
            ).status,
        ).toBe(401);

        mockResolveAdmin.mockResolvedValue(SUPERADMIN);
        expect(
            (
                await GET_TEMPLATE(
                    request('GET', 'https://example.test/api/admin/partner-wholesale-templates/C'),
                    templateContext('C'),
                )
            ).status,
        ).toBe(400);
        expect(mockListTemplate).not.toHaveBeenCalled();
    });

    it('returns the selected template with pending partner count', async () => {
        mockTenantCount.mockResolvedValue(2);
        const response = await GET_TEMPLATE(
            request('GET', 'https://example.test/api/admin/partner-wholesale-templates/B'),
            templateContext('B'),
        );

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ pending_tenant_count: 2, prices: [] });
        expect(mockListTemplate).toHaveBeenCalledExactlyOnceWith('B');
    });

    it('saves only shared wholesale template fields', async () => {
        const body = {
            prices: [
                { group_key: 'text', model: 'model-x', condition: '', ratio: 0.4 },
                {
                    group_key: 'sd-official',
                    model: 'seedance',
                    condition: '480p·none',
                    price_cny_per_million_tokens: 30,
                },
            ],
            group_prices: [{ group_key: 'text', ratio: 0.4 }],
            group_purchase_markups: [{ group_key: 'text', markup_percent: 10 }],
        };
        const response = await PUT_TEMPLATE(
            request('PUT', 'https://example.test/api/admin/partner-wholesale-templates/A', body),
            templateContext('A'),
        );

        expect(response.status).toBe(200);
        expect(mockSaveTemplate).toHaveBeenCalledExactlyOnceWith(
            'A',
            body.prices,
            body.group_prices,
            body.group_purchase_markups,
        );
    });

    it('returns committed template values when remote sync is pending', async () => {
        mockSaveTemplate.mockRejectedValue(new PartnerPricingSyncPendingError('同步待重试'));
        mockListTemplate.mockResolvedValue({ prices: [{ model: 'saved' }], group_defaults: [] });
        mockTenantCount.mockResolvedValue(1);

        const response = await PUT_TEMPLATE(
            request('PUT', 'https://example.test/api/admin/partner-wholesale-templates/A', {
                group_prices: [{ group_key: 'text', ratio: 0.4 }],
            }),
            templateContext('A'),
        );

        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({
            error: 'partner_pricing_sync_pending',
            prices: [{ model: 'saved' }],
            pending_tenant_count: 1,
        });
    });
});

describe('partner tier assignment admin route', () => {
    it('rejects unauthenticated, invalid, platform, missing, and unactivated tenants', async () => {
        mockResolveAdmin.mockResolvedValue(null);
        expect(
            (
                await PUT_TIER(
                    request('PUT', `https://example.test/api/admin/tenants/${TENANT_ID}/partner-wholesale-tier`, {
                        tier: 'B',
                    }),
                    partnerContext(),
                )
            ).status,
        ).toBe(401);

        mockResolveAdmin.mockResolvedValue(SUPERADMIN);
        expect(
            (
                await PUT_TIER(
                    request('PUT', `https://example.test/api/admin/tenants/${PLATFORM_ID}/partner-wholesale-tier`, {
                        tier: 'B',
                    }),
                    partnerContext(PLATFORM_ID),
                )
            ).status,
        ).toBe(400);
        expect(
            (
                await PUT_TIER(
                    request('PUT', `https://example.test/api/admin/tenants/${TENANT_ID}/partner-wholesale-tier`, {
                        tier: 'C',
                    }),
                    partnerContext(),
                )
            ).status,
        ).toBe(400);

        mockTenantFindUnique.mockResolvedValue(null);
        expect(
            (
                await PUT_TIER(
                    request('PUT', `https://example.test/api/admin/tenants/${TENANT_ID}/partner-wholesale-tier`, {
                        tier: 'B',
                    }),
                    partnerContext(),
                )
            ).status,
        ).toBe(404);

        mockTenantFindUnique.mockResolvedValue({ id: TENANT_ID, partner_owner_id: null });
        expect(
            (
                await PUT_TIER(
                    request('PUT', `https://example.test/api/admin/tenants/${TENANT_ID}/partner-wholesale-tier`, {
                        tier: 'B',
                    }),
                    partnerContext(),
                )
            ).status,
        ).toBe(409);
        expect(mockUpdateTier).not.toHaveBeenCalled();
    });

    it('returns persisted tier and pending state after a post-commit sync failure', async () => {
        mockUpdateTier.mockRejectedValue(new PartnerPricingSyncPendingError('同步待重试'));
        mockTenantFindUnique
            .mockResolvedValueOnce({ id: TENANT_ID, partner_owner_id: 'owner-id' })
            .mockResolvedValueOnce({ partner_wholesale_tier: 'B', partner_price_sync_pending: true });

        const response = await PUT_TIER(
            request('PUT', `https://example.test/api/admin/tenants/${TENANT_ID}/partner-wholesale-tier`, {
                tier: 'B',
            }),
            partnerContext(),
        );

        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({
            error: 'partner_pricing_sync_pending',
            partner_wholesale_tier: 'B',
            partner_price_sync_pending: true,
        });
    });

    it('returns authoritative assignment state after success', async () => {
        mockUpdateTier.mockResolvedValue(undefined);

        const response = await PUT_TIER(
            request('PUT', `https://example.test/api/admin/tenants/${TENANT_ID}/partner-wholesale-tier`, {
                tier: 'B',
            }),
            partnerContext(),
        );

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            id: TENANT_ID,
            partner_wholesale_tier: 'B',
            partner_price_sync_pending: false,
        });
    });
});
