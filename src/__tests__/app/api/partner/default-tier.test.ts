import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { mockResolveAdmin, mockTenantFindUnique, mockTenantUpdate, mockQuotes } = vi.hoisted(() => ({
    mockResolveAdmin: vi.fn(),
    mockTenantFindUnique: vi.fn(),
    mockTenantUpdate: vi.fn(),
    mockQuotes: vi.fn(),
}));

vi.mock('@/lib/admin/auth', () => ({ resolveAdmin: (...args: unknown[]) => mockResolveAdmin(...args) }));
vi.mock('@/lib/db', () => ({
    prisma: {
        tenant: {
            findUnique: (...args: unknown[]) => mockTenantFindUnique(...args),
            update: (...args: unknown[]) => mockTenantUpdate(...args),
        },
    },
}));
vi.mock('@/lib/partner/model-pricing', () => ({
    loadPartnerModelQuotes: (...args: unknown[]) => mockQuotes(...args),
}));
vi.mock('@/lib/channel-group', () => ({
    listEnabledChannelGroups: async () => [
        ...TIERS.map((tier) => ({ ...tier, is_default: tier.key === 'basic' })),
        { key: 'owner-only', is_default: false },
    ],
}));

import { GET, PUT } from '@/app/api/partner/default-tier/route';

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const TIERS = [
    { key: 'basic', display_name: '基础', description: null, newapi_group: 'basic-group' },
    { key: 'pro', display_name: '专业', description: '更多能力', newapi_group: 'pro-group' },
];

function request(method: 'GET' | 'PUT', body?: unknown) {
    return new NextRequest('http://localhost/api/partner/default-tier', {
        method,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    mockResolveAdmin.mockResolvedValue({ tenant_id: TENANT_ID, role: 'staff' });
    mockTenantFindUnique.mockResolvedValue({ partner_default_tier_key: 'pro' });
    mockTenantUpdate.mockResolvedValue({});
    mockQuotes.mockResolvedValue({
        prices: new Map(),
        ratios: new Map(),
        configured: new Set(),
        openTiers: new Set(['basic', 'pro']),
    });
});

describe('/api/partner/default-tier', () => {
    it('returns only the current partner setting and customer-sellable tiers', async () => {
        const response = await GET(request('GET'));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            default_tier_key: 'pro',
            automatic_tier_key: 'basic',
            default_tier_available: true,
            tiers: TIERS,
        });
        expect(mockQuotes).toHaveBeenCalledWith(TENANT_ID, { forOwner: false });
    });

    it('updates only this tenant after validating the tier is currently sellable', async () => {
        const response = await PUT(request('PUT', { tier_key: 'basic' }));
        expect(response.status).toBe(200);
        expect(mockTenantUpdate).toHaveBeenCalledWith({
            where: { id: TENANT_ID },
            data: { partner_default_tier_key: 'basic' },
            select: { id: true },
        });
        expect(mockQuotes).toHaveBeenCalledTimes(1);
        expect((await response.json()).default_tier_key).toBe('basic');
    });

    it('rejects a tier the partner cannot currently sell', async () => {
        const response = await PUT(request('PUT', { tier_key: 'retired' }));
        expect(response.status).toBe(400);
        expect((await response.json()).error).toBe('tier_not_sellable');
        expect(mockTenantUpdate).not.toHaveBeenCalled();
    });

    it('reports a stale setting without silently overwriting it', async () => {
        mockTenantFindUnique.mockResolvedValue({ partner_default_tier_key: 'retired' });
        const response = await GET(request('GET'));
        expect(await response.json()).toMatchObject({
            default_tier_key: 'retired',
            default_tier_available: false,
            automatic_tier_key: 'basic',
        });
        expect(mockTenantUpdate).not.toHaveBeenCalled();
    });

    it('clears only the current override when Automatic is selected', async () => {
        const response = await PUT(request('PUT', { tier_key: null }));
        expect(await response.json()).toMatchObject({ default_tier_key: null, automatic_tier_key: 'basic' });
        expect(mockTenantUpdate).toHaveBeenCalledWith({
            where: { id: TENANT_ID },
            data: { partner_default_tier_key: null },
            select: { id: true },
        });
    });

    it('rejects a tenant specified by the client', async () => {
        const response = await PUT(request('PUT', { tier_key: 'basic', tenant_id: 'another-partner' }));
        expect(response.status).toBe(400);
        expect(mockTenantUpdate).not.toHaveBeenCalled();
    });

    it('rejects a wholesale-only group even for the owner', async () => {
        const response = await PUT(request('PUT', { tier_key: 'owner-only' }));
        expect(response.status).toBe(400);
        expect(mockQuotes).toHaveBeenCalledWith(TENANT_ID, { forOwner: false });
        expect(mockTenantUpdate).not.toHaveBeenCalled();
    });

    it('requires an authenticated staff member for reading or saving', async () => {
        mockResolveAdmin.mockResolvedValue(null);
        expect((await GET(request('GET'))).status).toBe(401);
        expect((await PUT(request('PUT', { tier_key: 'basic' }))).status).toBe(401);
        expect(mockResolveAdmin).toHaveBeenCalledWith(expect.anything(), 'staff');
        expect(mockTenantFindUnique).not.toHaveBeenCalled();
        expect(mockTenantUpdate).not.toHaveBeenCalled();
    });

    it.each([null, '00000000-0000-0000-0000-000000000001'])('refuses platform admins (%s)', async (tenant_id) => {
        mockResolveAdmin.mockResolvedValue({ tenant_id, role: 'superadmin' });
        expect((await GET(request('GET'))).status).toBe(403);
        expect((await PUT(request('PUT', { tier_key: 'basic' }))).status).toBe(403);
        expect(mockTenantUpdate).not.toHaveBeenCalled();
    });
});
