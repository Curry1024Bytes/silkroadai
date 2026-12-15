import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, POST } from '../route';
import { getModelGroupMap } from '@/lib/chat/model-groups';
import { getOrCreateSystemToken } from '@/lib/newapi/system-token';
import { resolveActiveStudioAccount } from '@/lib/toonflow/grants';
import {
    authenticateWorkerNode,
    beginWorkspaceActivity,
    endWorkspaceActivity,
} from '@/lib/toonflow/workspace-scheduler';

const { workspaceFind, taskUpsert, taskFind, submissionFind, submissionCreate, submissionUpdate } = vi.hoisted(() => ({
    workspaceFind: vi.fn(),
    taskUpsert: vi.fn(),
    taskFind: vi.fn(),
    submissionFind: vi.fn(),
    submissionCreate: vi.fn(),
    submissionUpdate: vi.fn(),
}));
vi.mock('@/lib/db', () => {
    const client = {
        toonflowWorkspace: { findUnique: workspaceFind },
        toonflowModelTask: { upsert: taskUpsert, findUnique: taskFind },
        toonflowModelSubmission: { findUnique: submissionFind, createMany: submissionCreate, update: submissionUpdate },
    };
    return { prisma: { ...client, $transaction: (action: (tx: typeof client) => unknown) => action(client) } };
});
vi.mock('@/lib/toonflow/studio-settings', async () => {
    const { builtinProfile } = await import('@/lib/toonflow/capabilities');
    const { getActiveSdSpecialModels } = await import('@/lib/sd-special-video');
    return {
        loadStudioProfiles: vi.fn(async () => {
            const map = await getModelGroupMap();
            return new Map(
                [...map.keys(), ...getActiveSdSpecialModels()].flatMap((id) => {
                    const profile = builtinProfile(id);
                    return profile ? [[id, profile] as const] : [];
                }),
            );
        }),
    };
});
const { accountPrices, partnerDisplay } = vi.hoisted(() => ({ accountPrices: vi.fn(), partnerDisplay: vi.fn() }));
vi.mock('@/lib/models/catalog-browser', () => ({ loadBrowserCatalog: accountPrices }));
vi.mock('@/lib/models/machine-catalog', () => ({ loadCatalogMeta: async () => new Map() }));
vi.mock('@/lib/partner/display-pricing', () => ({ loadPartnerPriceDisplay: partnerDisplay }));
vi.mock('@/lib/chat/model-groups', () => ({ getModelGroupMap: vi.fn() }));
vi.mock('@/lib/newapi/system-token', () => ({ getOrCreateSystemToken: vi.fn() }));
vi.mock('@/lib/toonflow/access', () => ({ getToonflowConfig: () => ({ selfService: true }) }));
vi.mock('@/lib/toonflow/grants', () => ({ resolveActiveStudioAccount: vi.fn() }));
vi.mock('@/lib/toonflow/workspace-scheduler', () => ({
    authenticateWorkerNode: vi.fn(),
    beginWorkspaceActivity: vi.fn(),
    endWorkspaceActivity: vi.fn(),
}));
vi.mock('@/lib/seedance/tools-proxy-base', () => ({ PORTAL_SELF_V1_BASE: 'http://localhost:3002' }));

const nodeId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const key = 'w' + 'b'.repeat(32);
const bearer = 'c'.repeat(43);
const submissionId = 'e32ea3f4-63c3-4c24-9344-9179280c215e';
const account = { id: 'real-customer', tenant_id: 'partner-tenant' };
const row = { id: 'workspace', user_id: account.id, tenant_id: account.tenant_id, node_id: nodeId, state: 'ready' };
const fetchMock = vi.fn<typeof fetch>();
function request(path = 'models', body?: object) {
    return (body ? POST : GET)(
        new NextRequest('https://private.test/api/internal/toonflow/node/' + nodeId + '/models/' + key + '/' + path, {
            headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
            ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        }),
        { params: Promise.resolve({ nodeId, instanceKey: key, path: path.split('?')[0].split('/') }) },
    );
}
beforeEach(() => {
    vi.clearAllMocks();
    partnerDisplay.mockResolvedValue({ tenantId: account.tenant_id });
    accountPrices.mockResolvedValue({
        tiers: [],
        models: [{ slug: 'gpt-image-2-1k', pricesByTier: { image: { per_image_cny: 1.25 } } }],
    });
    vi.stubEnv('TOONFLOW_MANAGED_MODELS_ENABLED', 'true');
    vi.stubGlobal('fetch', fetchMock);
    workspaceFind.mockResolvedValue(row);
    submissionFind.mockResolvedValue(null);
    submissionCreate.mockResolvedValue({ count: 1 });
    submissionUpdate.mockResolvedValue({});
    vi.mocked(authenticateWorkerNode).mockResolvedValue({ id: nodeId } as NonNullable<
        Awaited<ReturnType<typeof authenticateWorkerNode>>
    >);
    vi.mocked(beginWorkspaceActivity).mockResolvedValue(row.id);
    vi.mocked(resolveActiveStudioAccount).mockResolvedValue(account);
    vi.mocked(getModelGroupMap).mockResolvedValue(new Map([['gpt-image-2-1k', { group: 'image' }]]));
    vi.mocked(getOrCreateSystemToken).mockResolvedValue('sk-test-customer');
    fetchMock.mockResolvedValue(
        Response.json({ data: [{ id: 'gpt-image-2-1k', silkroadai: { pricing: { per_image_cny: 1.25 } } }] }),
    );
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe('dynamic node model route', () => {
    it('rejects unknown or unhealthy node credentials', async () => {
        vi.mocked(authenticateWorkerNode).mockResolvedValueOnce(null);
        expect((await request()).status).toBe(401);
        expect(workspaceFind).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it('rejects unregistered, differently assigned and non-ready workspaces', async () => {
        for (const value of [null, { ...row, node_id: 'other-node' }, { ...row, state: 'stopped' }]) {
            workspaceFind.mockResolvedValueOnce(value);
            expect((await request()).status).toBe(403);
        }
        expect(beginWorkspaceActivity).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it('binds shared model calls to the active workspace and rejects mixed node modes', async () => {
        workspaceFind.mockResolvedValue({ ...row, shared_revision: 0 });
        expect((await request()).status).toBe(403);
        vi.mocked(authenticateWorkerNode).mockResolvedValue({ id: nodeId, shared_runtime: true } as NonNullable<
            Awaited<ReturnType<typeof authenticateWorkerNode>>
        >);
        workspaceFind.mockResolvedValueOnce(row);
        expect((await request()).status).toBe(403);
        vi.mocked(resolveActiveStudioAccount).mockResolvedValueOnce({ ...account, tenant_id: 'another-partner' });
        expect((await request()).status).toBe(403);
        expect((await request()).status).toBe(200);
        expect(getModelGroupMap).toHaveBeenCalledWith(account.tenant_id, account.id, 'studio');
        expect(accountPrices).toHaveBeenCalledWith(account.id, {
            partner: { tenantId: account.tenant_id },
            useNewApiGroupNames: true,
        });
        expect(getOrCreateSystemToken).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(beginWorkspaceActivity).not.toHaveBeenCalled();
        expect(endWorkspaceActivity).not.toHaveBeenCalled();
    });
    it('rejects an inactive grant or current tenant that differs from the stored workspace', async () => {
        vi.mocked(resolveActiveStudioAccount).mockResolvedValueOnce(null);
        expect((await request()).status).toBe(401);
        vi.mocked(resolveActiveStudioAccount).mockResolvedValueOnce({ ...account, tenant_id: 'other-tenant' });
        expect((await request()).status).toBe(403);
        expect(getModelGroupMap).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(endWorkspaceActivity).toHaveBeenCalledTimes(2);
    });
    it('returns the bound customer catalog through GET only and retains opaque credentials', async () => {
        const response = await request();
        expect(response.status).toBe(200);
        expect(authenticateWorkerNode).toHaveBeenCalledWith(nodeId, bearer);
        expect(workspaceFind).toHaveBeenCalledWith({ where: { instance_key: key } });
        expect(beginWorkspaceActivity).toHaveBeenCalledWith(account.tenant_id, account.id);
        expect(getModelGroupMap).toHaveBeenCalledWith(account.tenant_id, account.id, 'studio');
        expect(accountPrices).toHaveBeenCalledWith(account.id, {
            partner: { tenantId: account.tenant_id },
            useNewApiGroupNames: true,
        });
        expect(getOrCreateSystemToken).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(partnerDisplay).toHaveBeenCalledWith(account.tenant_id, { forOwner: false });
        const payload = await response.json();
        expect(payload.data[0]).toMatchObject({ group_name: 'image', selection_id: expect.any(String) });
        expect(payload.data[0].price_label).toBe('¥1.25/张');
        expect(JSON.stringify(payload)).not.toContain('sk-test-customer');
        expect(endWorkspaceActivity).toHaveBeenCalledWith(row.id);
    });
    it('retains the workspace identity and original billing group during submission and later polling', async () => {
        taskUpsert.mockResolvedValue({ workspace_id: row.id, group: 'image' });
        fetchMock
            .mockResolvedValueOnce(
                Response.json({ data: [{ id: 'gpt-image-2-1k', silkroadai: { pricing: { per_image_cny: 1.25 } } }] }),
            )
            .mockResolvedValueOnce(Response.json({ data: { task_id: 'image_123' } }));
        expect(
            (
                await request('images/generations?async=true', {
                    model: 'gpt-image-2-1k',
                    studio_submission_id: submissionId,
                })
            ).status,
        ).toBe(200);
        expect(submissionCreate).toHaveBeenCalledWith({
            data: {
                id: submissionId,
                workspace_id: row.id,
                user_id: account.id,
                tenant_id: account.tenant_id,
                kind: 'image',
                group: 'image',
            },
            skipDuplicates: true,
        });
        expect(submissionUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: { task_id: 'image_123' } }));
        expect(taskUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({
                    workspace_id: row.id,
                    user_id: account.id,
                    tenant_id: account.tenant_id,
                    group: 'image',
                }),
            }),
        );
        submissionFind.mockResolvedValueOnce({ workspace_id: 'other-workspace' });
        expect((await request('studio-submissions/' + submissionId)).status).toBe(404);
        submissionFind.mockResolvedValueOnce({ workspace_id: row.id, kind: 'image', task_id: 'image_123' });
        const recovered = await request('studio-submissions/' + submissionId);
        expect(recovered.status).toBe(200);
        expect(await recovered.json()).toMatchObject({ kind: 'image', task_id: 'image_123' });
        taskFind.mockResolvedValue({ workspace_id: 'other-workspace', group: 'image' });
        expect((await request('images/tasks/image_123')).status).toBe(404);
        taskFind.mockResolvedValue({ workspace_id: row.id, group: 'image' });
        fetchMock.mockResolvedValueOnce(Response.json({ data: { task_id: 'image_123', status: 'IN_PROGRESS' } }));
        expect((await request('images/tasks/image_123')).status).toBe(200);
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'GET']);
    });
    it('passes the existing billing denial through and keeps the catalog readable', async () => {
        const catalog = () =>
            Response.json({ data: [{ id: 'gpt-image-2-1k', silkroadai: { pricing: { per_image_cny: 1.25 } } }] });
        fetchMock
            .mockResolvedValueOnce(catalog())
            .mockResolvedValueOnce(Response.json({ error: { message: '余额不足' } }, { status: 402 }));
        expect((await request('images/generations?async=true', { model: 'gpt-image-2-1k' })).status).toBe(402);
        expect(taskUpsert).not.toHaveBeenCalled();
        expect((await request()).status).toBe(200);
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
        expect(accountPrices).toHaveBeenCalledTimes(1);
        expect(endWorkspaceActivity).toHaveBeenCalledTimes(2);
    });
});
