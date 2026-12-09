import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { getModelGroupMap } from '@/lib/chat/model-groups';
import { getOrCreateSystemToken } from '@/lib/newapi/system-token';
import { getToonflowConfig } from './access';
import { resolveActiveStudioAccount } from './grants';
import { handleManagedModels } from './managed-models';

const { tasks } = vi.hoisted(() => ({ tasks: { upsert: vi.fn(), findUnique: vi.fn() } }));
vi.mock('@/lib/db', () => ({ prisma: { toonflowModelTask: tasks } }));
vi.mock('@/lib/chat/model-groups', () => ({ getModelGroupMap: vi.fn() }));
vi.mock('@/lib/newapi/system-token', () => ({ getOrCreateSystemToken: vi.fn() }));
vi.mock('./access', () => ({ getToonflowConfig: vi.fn(), identifyWorkspace: vi.fn(() => 'customer') }));
vi.mock('./grants', () => ({ resolveActiveStudioAccount: vi.fn() }));
vi.mock('@/lib/seedance/tools-proxy-base', () => ({ PORTAL_SELF_V1_BASE: 'http://localhost:3002' }));

const account = { id: 'customer', tenant_id: 'partner' };
const fetchMock = vi.fn<typeof fetch>();
const componentPrice = {
    billing_details: {
        version: 1,
        mode: 'component_token',
        unit: 'cny_per_million_tokens',
        rates: { input: 5, output: 30, cache_read: null, image_input: 8, image_cache_read: null },
    },
};
const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
function imageCatalog(id = 'gpt-image-2-1k', pricing: unknown = { per_image_cny: 1.25 }) {
    return Response.json({ data: [{ id, silkroadai: { pricing } }] });
}
function request(path: string, body?: object, service = true) {
    return new NextRequest('http://localhost:3002/api/internal/toonflow/models/' + path, {
        method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', ...(service ? { 'X-Toonflow-Model-Service': '1' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
    });
}
async function call(path: string, body?: object, service = true) {
    return handleManagedModels(request(path, body, service), path.split('?')[0].split('/'));
}
beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('TOONFLOW_MANAGED_MODELS_ENABLED', 'true');
    vi.mocked(getToonflowConfig).mockReturnValue({} as NonNullable<ReturnType<typeof getToonflowConfig>>);
    vi.mocked(resolveActiveStudioAccount).mockResolvedValue(account);
    vi.mocked(getModelGroupMap).mockResolvedValue(
        new Map([
            ['gpt-6.1-sol', { group: 'text' }],
            ['gpt-image-2-1k', { group: 'image' }],
            ['sd-2-mini-480-novideo', { group: 'SD特惠' }],
            ['sd-2-mini-720-novideo', { group: 'SD特惠' }],
        ]),
    );
    vi.mocked(getOrCreateSystemToken).mockImplementation(
        async (_user, group) => 'sk-test-' + (group === 'SD特惠' ? 'video' : group),
    );
    tasks.upsert.mockResolvedValue({ group: 'image' });
    tasks.findUnique.mockResolvedValue(null);
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe('managed Studio model relay', () => {
    it('requires trusted service and an active entitled account', async () => {
        expect((await call('models', undefined, false)).status).toBe(404);
        vi.mocked(resolveActiveStudioAccount).mockResolvedValue(null);
        expect((await call('models')).status).toBe(401);
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it('returns price metadata from authenticated tenant-specific model catalogs', async () => {
        fetchMock.mockImplementation(async (_url, options) => {
            const key = new Headers(options?.headers).get('authorization');
            const id = key?.endsWith('text') ? 'gpt-6.1-sol' : key?.endsWith('image') ? 'gpt-image-2-1k' : 'sd-2-mini';
            return Response.json({
                data: [{ id, silkroadai: { pricing: { per_image_cny: 1.25 } } }, { id: 'unapproved' }],
            });
        });
        const result = await call('models');
        const data = (await result.json()).data;
        expect(data.map((item: { id: string }) => item.id)).toEqual(['gpt-6.1-sol', 'gpt-image-2-1k', 'sd-2-mini']);
        expect(data[1].price_label).toBe('¥1.25/张');
        expect(getOrCreateSystemToken).toHaveBeenCalledWith(account.id, 'image', account.tenant_id, true);
        expect(JSON.stringify(data)).not.toContain('sk-test');
    });
    it('rejects unsupported models/endpoints with zero relay calls', async () => {
        expect((await call('chat/completions', { model: 'unapproved' })).status).toBe(403);
        expect((await call('files', { model: 'gpt-6.1-sol' })).status).toBe(404);
        expect(
            (await call('images/generations?async=true&webhook=https://example.test', { model: 'gpt-image-2-1k' }))
                .status,
        ).toBe(404);
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it('forwards text streaming exactly once with a hidden system key', async () => {
        fetchMock.mockResolvedValue(new Response('data: ok\n\n', { headers: { 'content-type': 'text/event-stream' } }));
        const result = await call('chat/completions', { model: 'gpt-6.1-sol', messages: [], stream: true });
        expect(await result.text()).toContain('data: ok');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer sk-test-text' });
    });
    it('saves the accepted image task owner and exact group before returning the ID', async () => {
        fetchMock
            .mockResolvedValueOnce(imageCatalog())
            .mockResolvedValueOnce(Response.json({ data: { task_id: 'image_123' } }));
        const result = await call('images/generations?async=true', { model: 'gpt-image-2-1k', prompt: 'demo' });
        expect(result.status).toBe(200);
        expect(tasks.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: {
                    kind: 'image',
                    task_id: 'image_123',
                    user_id: account.id,
                    tenant_id: account.tenant_id,
                    group: 'image',
                },
            }),
        );
        expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({
            response_format: 'b64_json',
            n: 1,
        });
    });
    it('maps failed task persistence to an unknown-result error without resubmitting', async () => {
        fetchMock
            .mockResolvedValueOnce(imageCatalog())
            .mockResolvedValueOnce(Response.json({ data: { task_id: 'image_123' } }));
        tasks.upsert.mockRejectedValue(new Error('storage failure'));
        const result = await call('images/generations?async=true', { model: 'gpt-image-2-1k', prompt: 'demo' });
        expect(result.status).toBe(503);
        expect(await result.text()).toContain('image_123');
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
    });
    it('lists all live, priced GPT image SKUs from the account catalog and keeps token pricing units', async () => {
        vi.mocked(getModelGroupMap).mockResolvedValue(
            new Map([
                ['gpt-image-2', { group: 'image' }],
                ['gpt-image-2.5-flare', { group: 'image' }],
                ['gpt-image-2.5-sunburst', { group: 'image' }],
                ['gpt-image-2-1k', { group: 'image' }],
                ['gpt-image-unpriced', { group: 'image' }],
                ['nano-banana', { group: 'image' }],
                ['gpt-image-unavailable', { group: 'image' }],
            ]),
        );
        fetchMock.mockResolvedValue(
            Response.json({
                data: [
                    ...[
                        'gpt-image-2',
                        'gpt-image-2.5-flare',
                        'gpt-image-2.5-sunburst',
                        'nano-banana',
                        'gpt-image-unrouted',
                    ].map((id) => ({ id, silkroadai: { pricing: componentPrice } })),
                    { id: 'gpt-image-2-1k', silkroadai: { pricing: { per_image_cny: 1.25 } } },
                    { id: 'gpt-image-unpriced', silkroadai: { pricing: null } },
                ],
            }),
        );
        const { data } = await (await call('models')).json();
        expect(data.map((item: { id: string }) => item.id)).toEqual([
            'gpt-image-2',
            'gpt-image-2.5-flare',
            'gpt-image-2.5-sunburst',
            'gpt-image-2-1k',
        ]);
        for (const model of data) expect(model.modality).toBe('image');
        expect(data[1].price_label).toContain('文本输入 ¥5 / 百万 token');
        expect(data[1].price_label).toContain('输出 ¥30 / 百万 token');
        expect(data[1].price_label).toContain('图片输入 ¥8 / 百万 token');
    });
    it('submits the selected priced image model and reference image once with the original group key', async () => {
        vi.mocked(getModelGroupMap).mockResolvedValue(new Map([['gpt-image-2.5-flare', { group: 'image' }]]));
        fetchMock
            .mockResolvedValueOnce(imageCatalog('gpt-image-2.5-flare', componentPrice))
            .mockResolvedValueOnce(Response.json({ data: { task_id: 'image_123' } }));
        const body = {
            model: 'gpt-image-2.5-flare',
            prompt: 'demo',
            quality: 'max',
            size: '1024x1024',
            output_format: 'webp',
            images: [{ image_url: `data:image/png;base64,${tinyPng}` }],
        };
        expect((await call('images/edits?async=true', body)).status).toBe(200);
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
        expect(fetchMock.mock.calls[1][0]).toBe('http://localhost:3002/v1/images/edits?async=true');
        expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
            ...body,
            response_format: 'b64_json',
            n: 1,
        });
        expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({ Authorization: 'Bearer sk-test-image' });
        expect(tasks.upsert).toHaveBeenCalledWith(
            expect.objectContaining({ create: expect.objectContaining({ group: 'image' }) }),
        );
    });
    it('refuses an image submission after its live catalog price or model is removed', async () => {
        const body = { model: 'gpt-image-2-1k', prompt: 'demo' };
        fetchMock
            .mockResolvedValueOnce(imageCatalog('gpt-image-2-1k', null))
            .mockResolvedValueOnce(imageCatalog('gpt-image-2.5-flare', componentPrice));
        expect((await call('images/generations?async=true', body)).status).toBe(403);
        expect((await call('images/generations?async=true', body)).status).toBe(403);
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET']);
        expect(tasks.upsert).not.toHaveBeenCalled();
    });
    it('delivers an owned completed image task with inline data as base64', async () => {
        tasks.findUnique.mockResolvedValue({ group: 'image' });
        fetchMock.mockResolvedValue(
            Response.json({
                data: {
                    task_id: 'image_123',
                    status: 'SUCCESS',
                    data: { data: [{ url: `data:image/png;base64,${tinyPng}`, b64_json: '' }] },
                },
            }),
        );
        const result = await call('images/tasks/image_123');
        expect(result.status).toBe(200);
        expect((await result.json()).data).toMatchObject({
            task_id: 'image_123',
            status: 'SUCCESS',
            data: { output_format: 'png', data: [{ b64_json: tinyPng }] },
        });
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
    });
    it('retains the successful generation status and task ID when media delivery is unavailable', async () => {
        tasks.findUnique.mockResolvedValue({ group: 'image' });
        fetchMock.mockResolvedValue(
            Response.json({
                data: {
                    task_id: 'image_123',
                    status: 'SUCCESS',
                    data: { data: [{ url: 'https://external.example/image.png' }] },
                },
            }),
        );
        const result = await call('images/tasks/image_123');
        expect(result.status).toBe(200);
        const payload = await result.json();
        expect(payload.data.status).toBe('SUCCESS');
        expect(payload.data.delivery_error).toContain('image_123');
        expect(JSON.stringify(payload)).not.toContain('external.example');
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
    });
    it('queries only owned tasks and retains their original group', async () => {
        expect((await call('videos/task_missing')).status).toBe(404);
        expect(fetchMock).not.toHaveBeenCalled();
        tasks.findUnique.mockResolvedValue({ group: 'original-group' });
        fetchMock.mockResolvedValue(Response.json({ id: 'task_abc', status: 'completed' }));
        expect((await call('videos/task_abc')).status).toBe(200);
        expect(tasks.findUnique).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    kind_task_id_user_id_tenant_id: {
                        kind: 'video',
                        task_id: 'task_abc',
                        user_id: account.id,
                        tenant_id: account.tenant_id,
                    },
                },
            }),
        );
        expect(getOrCreateSystemToken).toHaveBeenCalledWith(account.id, 'original-group', account.tenant_id, true);
    });
    it('refuses unapproved media redirects with zero secondary fetches', async () => {
        tasks.findUnique.mockResolvedValue({ group: 'original-group' });
        fetchMock.mockResolvedValue(
            new Response(null, { status: 302, headers: { Location: 'https://example.test/video.mp4' } }),
        );
        expect((await call('videos/task_abc/content')).status).toBe(502);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});
