import { beforeEach, describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mock = vi.hoisted(() => ({
    admin: vi.fn(),
    account: vi.fn(),
    save: vi.fn(),
    identity: vi.fn(),
    available: vi.fn(),
}));
vi.mock('@/lib/admin/auth', () => ({ resolveAdmin: mock.admin }));
vi.mock('@/lib/admin-auth', () => ({ unauthorizedResponse: () => Response.json({}, { status: 401 }) }));
vi.mock('@/lib/db', () => ({ prisma: {} }));
vi.mock('@/lib/model-probes/budget', async (load) => ({
    ...(await load<typeof import('@/lib/model-probes/budget')>()),
    saveProbeSettings: mock.save,
    readProbeSettings: async () => ({ accountId: owner }),
}));
vi.mock('@/lib/model-probes/targets', () => ({ probeTargets: async () => [] }));
vi.mock('@/lib/model-quality/targets', () => ({ findQualityMonitorAccount: mock.account }));
vi.mock('@/lib/model-quality/settings', () => ({ qualitySchedulersAvailable: mock.available }));
vi.mock('@/lib/newapi/client', () => ({ getTokenRevocationCustomerIdentity: mock.identity }));
import { PATCH, GET } from './route';
const owner = '55c84290-d81f-4427-ab6a-39952bce9aac';
const settings = { enabled: true, budget: 15, accountId: owner };
function request(patch = {}) {
    return new NextRequest('http://test.invalid/api/admin/model-quality/probes', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...settings, ...patch }),
    });
}
describe('paid probe authorization', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mock.admin.mockResolvedValue({});
        mock.available.mockReturnValue(true);
        mock.account.mockResolvedValue({ portalUserId: owner, auth: { userId: 21 } });
        mock.identity.mockResolvedValue({ id: 21, status: 1 });
    });
    it('requires superadmin for configuration and usage', async () => {
        mock.admin.mockResolvedValue(null);
        expect((await GET(request())).status).toBe(401);
        expect((await PATCH(request())).status).toBe(401);
        expect(mock.admin).toHaveBeenCalledWith(expect.anything(), 'superadmin');
        expect(mock.save).not.toHaveBeenCalled();
    });
    it('rejects invalid budgets, extra parameters, disabled schedulers and non-owned accounts', async () => {
        for (const patch of [{ budget: 0 }, { budget: 16 }, { budget: 1.5 }, { origin: 'https://example.org' }])
            expect((await PATCH(request(patch))).status).toBe(400);
        mock.available.mockReturnValueOnce(false);
        expect((await PATCH(request())).status).toBe(409);
        mock.identity.mockResolvedValueOnce({ id: 22, status: 1 });
        expect((await PATCH(request())).status).toBe(409);
        mock.account.mockResolvedValueOnce(null);
        expect((await PATCH(request())).status).toBe(409);
        expect(mock.save).not.toHaveBeenCalled();
    });
    it('allows an explicit start and still permits pausing after account loss', async () => {
        expect((await PATCH(request())).status).toBe(200);
        expect(mock.save).toHaveBeenCalledWith(settings);
        mock.available.mockReturnValue(false);
        mock.account.mockResolvedValue(null);
        expect((await PATCH(request({ enabled: false, accountId: null }))).status).toBe(200);
        expect(mock.save).toHaveBeenLastCalledWith({ ...settings, enabled: false });
    });
});
