import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/admin/channel-groups/[id]/retire-empty/route';
const mocks = vi.hoisted(() => ({ resolveAdmin: vi.fn(), previewEmptyGroup: vi.fn(), submitEmptyGroup: vi.fn() }));
vi.mock('@/lib/admin/auth', () => mocks);
vi.mock('@/lib/admin/empty-group-job', () => mocks);
vi.mock('@/lib/db', () => ({ prisma: {} }));
const id = 'eb6b5caf-45d2-4092-b6f4-b20fca7ff61e';
const admin = { role: 'superadmin', tenant_id: null };
const choice = { mode: 'revoke', targetId: null, accountId: null };
function request(body: unknown, site = 'same-origin') {
    return POST(
        new NextRequest(`https://example.test/api/admin/channel-groups/${id}/retire-empty`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'sec-fetch-site': site },
            body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ id }) },
    );
}
beforeEach(() => {
    vi.stubEnv('NEWAPI_GROUP_SYNC_MODE', 'mirror');
    mocks.resolveAdmin.mockResolvedValue(admin);
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
});
it('requires a platform superadmin in mirror mode', async () => {
    const body = { action: 'preview', choice };
    mocks.resolveAdmin.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...admin, tenant_id: 'foreign' });
    expect((await request(body)).status).toBe(403);
    expect(mocks.resolveAdmin).toHaveBeenCalledWith(expect.anything(), 'superadmin');
    expect((await request(body)).status).toBe(403);
    vi.stubEnv('NEWAPI_GROUP_SYNC_MODE', '');
    expect((await request(body)).status).toBe(403);
    expect(mocks.previewEmptyGroup).not.toHaveBeenCalled();
});
it('never executes writes during preview and forbids caching', async () => {
    mocks.previewEmptyGroup.mockResolvedValue({ issues: ['test'] });
    const response = await request({ action: 'preview', choice });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(mocks.submitEmptyGroup).not.toHaveBeenCalled();
});
it('rejects cross-site, partial, or injected confirmations', async () => {
    const body = { action: 'apply', choice, confirmName: 'old', confirmAccounts: true, previewToken: 'signed' };
    expect((await request(body, 'cross-site')).status).toBe(400);
    expect((await request({ ...body, confirmAccounts: undefined })).status).toBe(400);
    expect((await request({ ...body, keys: [1] })).status).toBe(400);
    expect(mocks.submitEmptyGroup).not.toHaveBeenCalled();
    mocks.submitEmptyGroup.mockResolvedValue('job');
    expect((await request(body)).status).toBe(202);
    expect(mocks.submitEmptyGroup).toHaveBeenCalledWith(id, choice, admin, 'signed', 'old', true);
});
