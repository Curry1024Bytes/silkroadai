/** #558/#566 proxy failure scenarios with LLmRoute catalog and quote semantics. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';

const PARTNER_TENANT_ID = 'partner-1';
const partnerHost = 'partner.test';
const fetchMock = vi.fn();
const mockGetCurrentUser = vi.fn();
const mockLoadPlazaData = vi.fn();
const mockLoadCatalog = vi.fn();
const mockResolveHost = vi.fn();
const mockLookupTenant = vi.fn();
const mockLoadPartnerQuotes = vi.fn();
vi.mock('@/lib/tenant/resolve', () => ({ resolveTenantByHost: (...args: unknown[]) => mockResolveHost(...args) }));
vi.mock('@/lib/partner/model-pricing', () => ({
    loadPartnerModelQuotes: (...args: unknown[]) => mockLoadPartnerQuotes(...args),
}));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser: (...args: unknown[]) => mockGetCurrentUser(...args) }));
vi.mock('@/lib/models/plaza-data', () => ({ loadPlazaData: (...args: unknown[]) => mockLoadPlazaData(...args) }));
vi.mock('@/lib/models/catalog-browser', () => ({
    loadBrowserCatalog: (...args: unknown[]) => mockLoadCatalog(...args),
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        tenant: { findUniqueOrThrow: (...args: unknown[]) => mockLookupTenant(...args) },
        channelGroup: { findMany: async () => [{ key: 'retail', newapi_group: 'internal-group' }] },
    },
}));
const names = ['gpt-5.4', 'claude-opus-4-8', 'never-seen', 'a', 'b'];
const catalog = {
    tiers: [{ key: 'retail', label: '标准档', isDefault: true }],
    models: names.map((slug) => ({ slug, pricesByTier: { retail: null } })),
};
const measured = { avg_latency_ms: 500, avg_tps: 30, success_rate: 99 };
function detail(model = 'gpt-5.4') {
    return {
        success: true,
        data: {
            model_name: model,
            summary: measured,
            groups: [{ group: 'internal-group', ...measured, avg_ttft_ms: 100, series: [] }],
        },
    };
}
function response(data: unknown) {
    return new Response(JSON.stringify(data), { status: 200 });
}
async function call(sub: string, search = '', host = 'portal.test') {
    const { GET } = await import('@/app/api/portal/models/[...path]/route');
    return GET(new NextRequest(`http://internal/api/portal/models/${sub}${search}`, { headers: { host } }), {
        params: Promise.resolve({ path: sub.split('/') }),
    });
}
beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    mockGetCurrentUser.mockReset();
    mockLoadPlazaData.mockReset();
    mockLoadCatalog.mockReset();
    mockGetCurrentUser.mockResolvedValue(null);
    mockLookupTenant.mockReset().mockResolvedValue({ partner_owner_id: 'owner', status: 'active' });
    mockResolveHost.mockReset().mockImplementation(async (host: string) => ({
        id: host === partnerHost ? PARTNER_TENANT_ID : PLATFORM_TENANT_ID,
        status: 'active',
        partner_owner_id: host === partnerHost ? 'owner' : null,
    }));
    mockLoadPartnerQuotes.mockReset().mockResolvedValue({
        openTiers: new Set(),
        prices: new Map(),
    });
    mockLoadCatalog.mockResolvedValue(catalog);
    mockLoadPlazaData.mockResolvedValue({ success: true, data: [{ model_name: 'gpt-5.4' }] });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('models proxy route', () => {
    it('404s anything outside the whitelist and never touches new-api', async () => {
        expect((await call('user/self')).status).toBe(404);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockLoadPlazaData).not.toHaveBeenCalled();
    });
    it('serves /pricing from the validated Portal catalog instead of raw upstream prices', async () => {
        const res = await call('pricing');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true, data: [{ model_name: 'gpt-5.4' }] });
        expect(mockLoadPlazaData).toHaveBeenCalledWith(null, null);
        expect(res.headers.get('cache-control')).toBe('private, no-store');
    });
    it('refreshes pricing on a white-label host using its empty partner price scope', async () => {
        const empty = { success: true, data: [], portal_tiers: [] };
        mockLoadPlazaData.mockImplementation(async (_viewer, partner) =>
            partner ? empty : { success: true, data: ['platform'] },
        );
        const res = await call('pricing', '', partnerHost);
        expect(await res.json()).toEqual(empty);
        expect(mockLoadPlazaData).toHaveBeenCalledWith(
            null,
            expect.objectContaining({ tenantId: PARTNER_TENANT_ID, openTiers: new Set() }),
        );
        expect(res.headers.get('cache-control')).toBe('private, no-store');
    });
    it.each([
        ['verified owner', { id: 'owner', tenant_id: PARTNER_TENANT_ID }, true],
        ['other staff', { id: 'staff', role: 'staff', tenant_id: PARTNER_TENANT_ID }, false],
        ['customer', { id: 'customer', tenant_id: PARTNER_TENANT_ID }, false],
        ['another tenant', { id: 'owner', tenant_id: 'partner-2' }, false],
        ['anonymous', null, false],
    ] as const)('selects the verified pricing scope for %s, ignoring URL hints', async (_, viewer, forOwner) => {
        mockGetCurrentUser.mockResolvedValueOnce(viewer);
        const res = await call('pricing', '?forOwner=true&tenantId=partner-2', partnerHost);
        expect(res.status).toBe(200);
        expect(mockLoadPartnerQuotes).toHaveBeenCalledWith(PARTNER_TENANT_ID, { forOwner });
        expect(mockLoadPlazaData).toHaveBeenCalledWith(
            viewer,
            expect.objectContaining({ tenantId: PARTNER_TENANT_ID, forOwner }),
        );
        expect(mockLookupTenant).not.toHaveBeenCalled();
    });
    it('verifies owner membership on the platform and fails closed when it cannot be checked', async () => {
        mockGetCurrentUser.mockResolvedValue({ id: 'owner', tenant_id: PARTNER_TENANT_ID });
        expect((await call('pricing')).status).toBe(200);
        expect(mockLookupTenant).toHaveBeenCalledWith(expect.objectContaining({ where: { id: PARTNER_TENANT_ID } }));
        expect(mockLoadPartnerQuotes).toHaveBeenLastCalledWith(PARTNER_TENANT_ID, { forOwner: true });
        mockLookupTenant.mockResolvedValueOnce({ partner_owner_id: 'owner', status: 'disabled' });
        expect((await call('pricing')).status).toBe(200);
        expect(mockLoadPartnerQuotes).toHaveBeenLastCalledWith(PARTNER_TENANT_ID, { forOwner: false });
        mockLookupTenant.mockRejectedValueOnce(new Error('tenant unavailable'));
        expect((await call('pricing')).status).toBe(503);
        expect(mockLoadPartnerQuotes).toHaveBeenCalledTimes(2);
    });
    it('refuses to return platform prices if the domain lookup fails', async () => {
        mockResolveHost.mockRejectedValueOnce(new Error('domain lookup failed'));
        expect((await call('pricing', '', partnerHost)).status).toBe(503);
        expect(mockLoadPlazaData).not.toHaveBeenCalled();
    });
    it('restricts performance lookups to models sold on the white-label host', async () => {
        mockLoadCatalog.mockResolvedValue({ models: [], tiers: [] });
        const summary = await call('perf-metrics/summary', '?recent_model=gpt-5.4', partnerHost);
        expect((await summary.json()).data.models).toEqual([]);
        expect((await call('perf-metrics', '?model=gpt-5.4', partnerHost)).status).toBe(404);
        expect(mockLoadCatalog).toHaveBeenCalledWith(undefined, {
            partner: expect.objectContaining({ tenantId: PARTNER_TENANT_ID }),
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it('forwards the query string (repeated recent_model) for perf-metrics/summary', async () => {
        fetchMock.mockResolvedValueOnce(response({ success: true, data: { models: [], recent_success_series: {} } }));
        await call('perf-metrics/summary', '?hours=24&recent_model=a&recent_model=b');
        expect(String(fetchMock.mock.calls[0][0])).toContain(
            '/api/perf-metrics/summary?hours=24&recent_model=a&recent_model=b',
        );
    });
    it('serves a 60s cache hit without re-fetching, keyed by full query', async () => {
        fetchMock.mockImplementation(async (url: URL) => response(detail(url.searchParams.get('model')!)));
        expect((await call('perf-metrics', '?model=gpt-5.4&hours=24')).headers.get('x-silkroadai-cache')).toBe('miss');
        expect((await call('perf-metrics', '?model=gpt-5.4&hours=24')).headers.get('x-silkroadai-cache')).toBe('hit');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await call('perf-metrics', '?model=claude-opus-4-8&hours=24');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    it('falls back to stale performance cache when new-api is unreachable, 502 when nothing cached', async () => {
        fetchMock.mockResolvedValueOnce(response(detail()));
        await call('perf-metrics', '?model=gpt-5.4');
        vi.useFakeTimers();
        vi.setSystemTime(Date.now() + 120_000);
        fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
        const stale = await call('perf-metrics', '?model=gpt-5.4');
        expect(stale.status).toBe(200);
        expect(stale.headers.get('x-silkroadai-cache')).toBe('stale');
        expect((await stale.json()).data.groups[0].group).toBe('标准档');
        fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
        expect((await call('perf-metrics', '?model=never-seen')).status).toBe(502);
    });
    it('never serves stale quotes after a price read failure or after a price publication', async () => {
        await call('pricing');
        mockLoadPlazaData.mockRejectedValueOnce(new Error('dedicated ratio unavailable'));
        expect((await call('pricing')).status).toBe(503);
        mockLoadPlazaData.mockResolvedValueOnce({ success: true, data: ['new price'] });
        expect((await (await call('pricing')).json()).data).toEqual(['new price']);
        expect(mockLoadPlazaData).toHaveBeenCalledTimes(3);
    });
    it('does not proxy unknown models or arbitrary query parameters', async () => {
        expect((await call('perf-metrics', '?model=hidden')).status).toBe(404);
        expect(fetchMock).not.toHaveBeenCalled();
        fetchMock.mockResolvedValueOnce(response(detail()));
        await call('perf-metrics', '?model=gpt-5.4&group=hidden&admin=true');
        const url = fetchMock.mock.calls[0][0] as URL;
        expect(url.searchParams.has('group')).toBe(false);
        expect(url.searchParams.has('admin')).toBe(false);
    });
});

describe('models proxy route — dedicated customer quotes', () => {
    const CUSTOMER = { id: 'customer-a', newapi_user_id: 816, newapi_access_token: 'cust-token' };
    it('anonymous pricing carries no customer identity', async () => {
        await call('pricing');
        expect(mockLoadPlazaData).toHaveBeenCalledWith(null, null);
    });
    it('passes each logged-in identity separately and never reuses customer prices for guests', async () => {
        mockGetCurrentUser
            .mockResolvedValueOnce(CUSTOMER)
            .mockResolvedValueOnce({ ...CUSTOMER, id: 'customer-b', newapi_user_id: 817 })
            .mockResolvedValueOnce(null);
        await call('pricing');
        await call('pricing');
        await call('pricing');
        expect(mockLoadPlazaData.mock.calls.map(([viewer]) => viewer?.id ?? null)).toEqual([
            'customer-a',
            'customer-b',
            null,
        ]);
    });
    it('perf-metrics never carries identity even when logged in', async () => {
        fetchMock.mockResolvedValueOnce(response({ success: true, data: { models: [] } }));
        mockGetCurrentUser.mockResolvedValue(CUSTOMER);
        await call('perf-metrics/summary', '?hours=24');
        expect(mockGetCurrentUser).not.toHaveBeenCalled();
        const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
        expect(headers.Authorization).toBeUndefined();
    });
    it('session lookup failure refuses pricing instead of substituting an anonymous quote', async () => {
        mockGetCurrentUser.mockRejectedValue(new Error('db down'));
        expect((await call('pricing')).status).toBe(503);
        expect(mockLoadPlazaData).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
