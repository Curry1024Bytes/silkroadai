import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { getModelGroupMap } from '@/lib/chat/model-groups';
import { getOrCreateSystemToken } from '@/lib/newapi/system-token';
import { CUSTOMER_API_BASE_URL } from '@/lib/public-config';
import { getActiveSdSpecialModels, sdSpecialSpecs } from '@/lib/sd-special-video';
import { getToonflowConfig } from './access';
import { resolveActiveStudioAccount } from './grants';
import { handleManagedModels, handleManagedModelsForUser } from './managed-models';

const { loadPrices, partnerDisplay } = vi.hoisted(() => ({ loadPrices: vi.fn(), partnerDisplay: vi.fn() }));
vi.mock('@/lib/models/catalog-browser', () => ({ loadBrowserCatalog: loadPrices }));
vi.mock('@/lib/models/machine-catalog', () => ({ loadCatalogMeta: async () => new Map() }));
vi.mock('@/lib/partner/display-pricing', () => ({ loadPartnerPriceDisplay: partnerDisplay }));
const { tasks, submissions } = vi.hoisted(() => ({
    tasks: { upsert: vi.fn(), findUnique: vi.fn() },
    submissions: { findUnique: vi.fn(), createMany: vi.fn(), update: vi.fn() },
}));
vi.mock('@/lib/db', () => {
    const client = { toonflowModelTask: tasks, toonflowModelSubmission: submissions };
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
vi.mock('@/lib/chat/model-groups', () => ({ getModelGroupMap: vi.fn() }));
vi.mock('@/lib/newapi/system-token', () => ({ getOrCreateSystemToken: vi.fn() }));
vi.mock('./access', () => ({ getToonflowConfig: vi.fn(), identifyWorkspace: vi.fn(() => 'customer') }));
vi.mock('./grants', () => ({ resolveActiveStudioAccount: vi.fn() }));
vi.mock('@/lib/seedance/tools-proxy-base', () => ({ PORTAL_SELF_V1_BASE: 'http://localhost:3002' }));

const account = { id: 'customer', tenant_id: 'partner' };
const submissionId = 'e32ea3f4-63c3-4c24-9344-9179280c215e';
const outcomeHeader = 'x-llmroute-submission-state';
const fetchMock = vi.fn<typeof fetch>();
const perSecond = {
    version: 1,
    mode: 'media',
    unit: 'cny_per_second',
    default_price: null,
    resolution_prices: { '480p': 0.5, '720p': 1 },
};
const perToken = {
    version: 1,
    mode: 'video_token',
    unit: 'cny_per_million_tokens',
    cells: [
        { resolution: '720p', video_input: 'none', price: 50 },
        { resolution: '1080p', video_input: 'none', price: 80 },
    ],
};
function videoItem(id: string, billing_details: unknown = perSecond) {
    return { id, silkroadai: { type: 'video', pricing: { billing_details } } };
}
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
async function callWorkspace(path: string, body?: object) {
    return handleManagedModelsForUser(
        request(path, body),
        path.split('?')[0].split('/'),
        account.id,
        account.tenant_id,
        'workspace',
    );
}
beforeEach(() => {
    vi.clearAllMocks();
    partnerDisplay.mockResolvedValue({});
    loadPrices.mockResolvedValue({
        tiers: [],
        models: [
            { slug: 'gpt-6.1-sol', pricesByTier: { text: { input_cny_per_1m: 1, output_cny_per_1m: 10 } } },
            { slug: 'gpt-image-2-1k', pricesByTier: { image: { per_image_cny: 1.25 } } },
            { slug: 'sd-2-mini', pricesByTier: { SD特惠: { billing_details: perSecond } } },
        ],
    });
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
    submissions.findUnique.mockResolvedValue(null);
    submissions.createMany.mockResolvedValue({ count: 1 });
    submissions.update.mockResolvedValue({});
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
        const result = await call('models');
        const data = (await result.json()).data;
        expect(data.map((item: { id: string }) => item.id)).toEqual(['gpt-6.1-sol', 'gpt-image-2-1k', 'sd-2-mini']);
        expect(data[1].price_label).toBe('$1.25/张');
        expect(loadPrices).toHaveBeenCalledTimes(1);
        expect(getOrCreateSystemToken).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(JSON.stringify(data)).not.toContain('sk-test');
    });
    it('keeps duplicate text models distinct and honors the selected tariff even when it costs more', async () => {
        const id = 'gpt-6.1-sol';
        const choices = [
            { group: 'text', name: '特惠', tier: 'cheap' },
            { group: 'premium', name: '官方', tier: 'official' },
        ];
        vi.mocked(getModelGroupMap).mockResolvedValue(new Map([[id, { group: 'text', choices }]]));
        loadPrices.mockResolvedValue({
            tiers: [],
            models: [
                {
                    slug: id,
                    pricesByTier: {
                        cheap: { input_cny_per_1m: 1, output_cny_per_1m: 10 },
                        official: { input_cny_per_1m: 8, output_cny_per_1m: 10 },
                    },
                },
            ],
        });
        fetchMock.mockImplementation(async (_url, options) => {
            if (options?.method === 'POST') return new Response('data: done');
            const premium = new Headers(options?.headers).get('authorization')?.endsWith('premium');
            return Response.json({
                data: [{ id, silkroadai: { pricing: { input_cny_per_1m: premium ? 8 : 1, output_cny_per_1m: 10 } } }],
            });
        });
        const { data } = await (await call('models')).json();
        expect(data).toHaveLength(2);
        expect(data[0]).toMatchObject({ id, group_name: '特惠', price_label: expect.stringContaining('$1/') });
        expect(data[1]).toMatchObject({ id, group_name: '官方', price_label: expect.stringContaining('$8/') });
        expect(data[1].selection_id).not.toEqual(data[0].selection_id);
        expect((await call('chat/completions', { model: id })).status).toBe(409);
        const request = { model: data[1].selection_id, messages: [], stream: true };
        expect((await call('chat/completions', request)).status).toBe(200);
        const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
        expect(posts).toHaveLength(1);
        expect(posts[0][1]?.headers).toMatchObject({ Authorization: 'Bearer sk-test-premium' });
        expect(JSON.parse(String(posts[0][1]?.body))).toEqual({ ...request, model: id });
        vi.mocked(getModelGroupMap).mockResolvedValue(new Map([[id, { group: 'text', choices: choices.slice(0, 1) }]]));
        fetchMock.mockClear();
        expect((await call('chat/completions', request)).status).toBe(403);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('binds the chosen image tariff to the task and rejects stale quoted choices before claiming', async () => {
        const id = 'gpt-image-2-1k';
        const choices = [
            { group: 'image', name: '标清', tier: 'a' },
            { group: 'image-premium', name: '专业', tier: 'b' },
        ];
        vi.mocked(getModelGroupMap).mockResolvedValue(new Map([[id, { group: 'image', choices }]]));
        loadPrices.mockResolvedValue({
            tiers: [],
            models: [{ slug: id, pricesByTier: { a: { per_image_cny: 1 }, b: { per_image_cny: 3 } } }],
        });
        fetchMock.mockImplementation(async (_url, options) => {
            if (options?.method === 'POST') return Response.json({ data: { task_id: 'chosen_image' } });
            const premium = new Headers(options?.headers).get('authorization')?.endsWith('image-premium');
            return imageCatalog(id, { per_image_cny: premium ? 3 : 1 });
        });
        const { data } = await (await callWorkspace('models')).json();
        expect(data).toHaveLength(2);
        expect(data[1].price_label).toBe('$3/张');
        const body = {
            model: data[1].selection_id,
            prompt: 'demo',
            studio_submission_id: '369f9107-ada1-425d-b33e-25f7520c4324',
        };
        fetchMock.mockResolvedValueOnce(Response.json({ data: [] }));
        expect((await callWorkspace('images/generations?async=true', body)).status).toBe(403);
        expect(submissions.createMany).not.toHaveBeenCalled();
        tasks.upsert.mockResolvedValue({ group: 'image-premium', workspace_id: 'workspace' });
        expect((await callWorkspace('images/generations?async=true', body)).status).toBe(200);
        expect(submissions.createMany).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ group: 'image-premium' }) }),
        );
        expect(tasks.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({ group: 'image-premium', task_id: 'chosen_image' }),
            }),
        );
    });

    it('offers every priced public video model with its own supported specs, without exposing internal SKUs', async () => {
        vi.stubEnv('PORTAL_SD_OFFICIAL_AND_SPECIAL_ENABLED', 'true');
        const special = getActiveSdSpecialModels();
        const official = [
            'doubao-seedance-2-5-260628',
            'doubao-seedance-2-0-260128',
            'doubao-seedance-2-0-fast-260128',
            'doubao-seedance-2-0-mini-260615',
            'doubao-seedance-flash-261101',
        ];
        const wan = ['480p', '720p', '1080p'].flatMap((tier) => [
            `wan3.0-${tier}-官方版`,
            `wan3.0-${tier}-prime-官方版`,
        ]);
        const map = new Map<string, { group: string }>();
        for (const id of special)
            for (const [, spec] of sdSpecialSpecs(id)) map.set(spec.withoutVideo[0], { group: 'SD特惠' });
        for (const id of official) map.set(id, { group: 'official' });
        for (const id of wan) map.set(id, { group: 'wan' });
        vi.mocked(getModelGroupMap).mockResolvedValue(map);
        loadPrices.mockResolvedValue({
            tiers: [],
            models: [
                ...special.map((slug) => ({ slug, pricesByTier: { SD特惠: { billing_details: perSecond } } })),
                ...official.map((slug) => ({ slug, pricesByTier: { official: { billing_details: perToken } } })),
                ...wan.map((slug) => ({
                    slug,
                    pricesByTier: {
                        wan: { billing_details: { ...perSecond, resolution_prices: {}, default_price: 2 } },
                    },
                })),
            ],
        });
        const data = (await (await callWorkspace('models')).json()).data;
        expect(data).toHaveLength(21);
        expect(data.map((item: { id: string }) => item.id)).toEqual([...special, ...official, ...wan]);
        const options = (id: string) => data.find((item: { id: string }) => item.id === id).video_options;
        expect(options('sd-2.0-fast-官方版')[0].min_seconds).toBe(5);
        expect(options(official[0])[0]).toMatchObject({ rate: 50, tokens_per_second: 21600, max_seconds: 30 });
        expect(options(official[2])).toHaveLength(1);
        expect(options(official[4])).toEqual([
            expect.objectContaining({ resolution: '720p', max_seconds: 4, ratios: ['16:9'] }),
        ]);
        expect(options(wan[5])).toEqual([expect.objectContaining({ resolution: '1080p', rate: 2 })]);
        expect(loadPrices).toHaveBeenCalledTimes(1);
        expect(getOrCreateSystemToken).not.toHaveBeenCalled();
    });
    it('intersects exact SKU access with current prices and rejects stale or unquoted inputs before claiming', async () => {
        vi.mocked(getModelGroupMap).mockResolvedValue(new Map([['sd-2-mini-480-novideo', { group: 'SD特惠' }]]));
        const params = {
            model: 'sd-2-mini',
            prompt: 'demo',
            duration: 10,
            resolution: '480p',
            studio_submission_id: submissionId,
        };
        fetchMock.mockImplementation(async () => Response.json({ data: [videoItem(params.model)] }));
        const data = (await (await callWorkspace('models')).json()).data;
        expect(data[0].video_options).toEqual([expect.objectContaining({ resolution: '480p', rate: 0.5 })]);
        for (const fields of [
            { resolution: '720p' },
            { duration: 16 },
            { duration: 4.2 },
            { aspect_ratio: '1:1' },
            { seconds: 30 },
            { metadata: { duration: 15 } },
            { references: [{ type: 'video', role: 'reference', url: 'https://example.org/file.mp4' }] },
        ]) {
            const invalid = await callWorkspace('videos', { ...params, ...fields });
            expect(invalid.status).toBe(400);
            expect(invalid.headers.get(outcomeHeader)).toBe('not_submitted');
        }
        const chat = await callWorkspace('chat/completions', params);
        expect(chat.status).toBe(400);
        expect(chat.headers.has(outcomeHeader)).toBe(false);
        expect((await callWorkspace('videos', { ...params, model: 'sd-2-mini-480-novideo' })).status).toBe(400);
        fetchMock.mockResolvedValueOnce(Response.json({ data: [videoItem(params.model, perToken)] }));
        const unavailable = await callWorkspace('videos', params);
        expect(unavailable.status).toBe(403);
        expect(unavailable.headers.get(outcomeHeader)).toBe('not_submitted');
        expect(submissions.createMany).not.toHaveBeenCalled();
        expect(fetchMock.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    });
    it('exposes reference audio only for verified SD models and forwards its HTTPS URL', async () => {
        const models = ['sd-2-vip', 'sd-2.5-flash'];
        vi.mocked(getModelGroupMap).mockResolvedValue(
            new Map([
                ['sd-2-vip-480-novideo', { group: 'SD特惠' }],
                ['sd-2.5-flash-480-novideo', { group: 'SD特惠' }],
                ['sd-2-mini-480-novideo', { group: 'SD特惠' }],
            ]),
        );
        loadPrices.mockResolvedValue({
            tiers: [],
            models: ['sd-2-vip', 'sd-2.5-flash', 'sd-2-mini'].map((slug) => ({
                slug,
                pricesByTier: { SD特惠: { billing_details: perSecond } },
            })),
        });
        const audioUrl = 'https://assets.example.org/reference.wav';
        const requests: Record<string, unknown>[] = [];
        tasks.upsert.mockResolvedValue({ group: 'SD特惠', workspace_id: 'workspace' });
        fetchMock.mockImplementation(async (_url, init) => {
            if (init?.method === 'POST') {
                requests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
                return Response.json({ id: 'task_audio_reference', status: 'queued' });
            }
            return Response.json({ data: [videoItem('sd-2-vip'), videoItem('sd-2.5-flash'), videoItem('sd-2-mini')] });
        });

        const catalog = (await (await callWorkspace('models')).json()).data;
        expect(
            catalog.map((item: { id: string; supports_reference_audio?: boolean }) => [
                item.id,
                item.supports_reference_audio,
            ]),
        ).toEqual([
            ['sd-2-mini', false],
            ['sd-2-vip', true],
            ['sd-2.5-flash', true],
        ]);
        expect(catalog.map((item: { id: string; audio?: boolean | 'optional' }) => [item.id, item.audio])).toEqual([
            ['sd-2-mini', undefined],
            ['sd-2-vip', undefined],
            ['sd-2.5-flash', true],
        ]);

        for (const model of models) {
            const result = await callWorkspace('videos', {
                model,
                prompt: '按参考音频的节奏生成画面',
                duration: 4,
                resolution: '480p',
                aspect_ratio: '16:9',
                references: [{ type: 'audio', role: 'reference', url: audioUrl }],
            });
            expect(result.status).toBe(200);
        }
        const rejected = await callWorkspace('videos', {
            model: 'sd-2-mini',
            prompt: '按参考音频的节奏生成画面',
            duration: 4,
            resolution: '480p',
            references: [{ type: 'audio', role: 'reference', url: audioUrl }],
        });
        expect(rejected.status).toBe(400);
        expect(requests).toEqual(
            models.map((model) => ({
                model,
                prompt: '按参考音频的节奏生成画面',
                duration: 4,
                resolution: '480p',
                aspect_ratio: '16:9',
                references: [{ type: 'audio', role: 'reference', url: audioUrl }],
            })),
        );
    });
    it.each([
        ['sd-2-mini', 'SD特惠', perSecond],
        ['doubao-seedance-2-5-260628', 'official', perToken],
        ['wan3.0-720p-prime-官方版', 'wan', perSecond],
    ] as const)('submits %s once using its group and protocol', async (model, group, price) => {
        if (group !== 'SD特惠') vi.mocked(getModelGroupMap).mockResolvedValue(new Map([[model, { group }]]));
        tasks.upsert.mockResolvedValue({ group, workspace_id: 'workspace' });
        fetchMock
            .mockResolvedValueOnce(Response.json({ data: [videoItem(model, price)] }))
            .mockResolvedValueOnce(Response.json({ id: 'task_123', status: 'queued' }));
        const url = 'https://example.org/file.png';
        const common = { model, prompt: 'demo', resolution: '720p', duration: 10 };
        const body = { ...common, aspect_ratio: '9:16', references: [{ type: 'image', role: 'reference', url }] };
        expect((await callWorkspace('videos', { ...body, studio_submission_id: submissionId })).status).toBe(200);
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
        expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual(
            group === 'official'
                ? {
                      ...common,
                      ratio: '9:16',
                      content: [{ type: 'image_url', image_url: { url }, role: 'reference_image' }],
                  }
                : body,
        );
        expect(submissions.createMany.mock.calls[0][0].data).toMatchObject({
            group,
            kind: 'video',
            workspace_id: 'workspace',
        });
    });
    it('only lists exact account tariffs and rechecks the credential before claiming a generation', async () => {
        loadPrices.mockResolvedValue({
            tiers: [],
            models: [
                { slug: 'gpt-6.1-sol', pricesByTier: { text: { input_cny_per_1m: 1, output_cny_per_1m: 2 } } },
                { slug: 'gpt-image-2-1k', pricesByTier: { other: { per_image_cny: 1.25 } } },
            ],
        });
        vi.mocked(getOrCreateSystemToken).mockRejectedValue(new Error('token unavailable'));
        const result = await callWorkspace('models');
        expect(result.status).toBe(200);
        expect((await result.json()).data).toEqual([expect.objectContaining({ id: 'gpt-6.1-sol' })]);
        const generation = await callWorkspace('images/generations?async=true', {
            model: 'gpt-image-2-1k',
            studio_submission_id: submissionId,
        });
        expect(generation.status).toBe(502);
        expect(submissions.createMany).not.toHaveBeenCalled();
        expect(getOrCreateSystemToken).toHaveBeenCalledWith(account.id, 'image', account.tenant_id, true);
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it('distinguishes complete catalog failure from an account with no routes', async () => {
        vi.mocked(getModelGroupMap).mockRejectedValueOnce(new Error('quotes unavailable'));
        expect((await callWorkspace('models')).status).toBe(502);
        loadPrices.mockRejectedValueOnce(new Error('catalog unavailable'));
        expect((await call('models')).status).toBe(502);
        vi.mocked(getModelGroupMap).mockResolvedValue(new Map());
        const result = await call('models');
        expect(result.status).toBe(200);
        expect(await result.json()).toEqual({ object: 'list', data: [] });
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
        loadPrices.mockResolvedValue({
            tiers: [],
            models: [
                ...[
                    'gpt-image-2',
                    'gpt-image-2.5-flare',
                    'gpt-image-2.5-sunburst',
                    'nano-banana',
                    'gpt-image-unrouted',
                ].map((slug) => ({ slug, pricesByTier: { image: componentPrice } })),
                { slug: 'gpt-image-2-1k', pricesByTier: { image: { per_image_cny: 1.25 } } },
                { slug: 'gpt-image-unpriced', pricesByTier: { image: null } },
            ],
        });
        const { data } = await (await call('models')).json();
        expect(data.map((item: { id: string }) => item.id)).toEqual([
            'gpt-image-2',
            'gpt-image-2.5-flare',
            'gpt-image-2.5-sunburst',
            'gpt-image-2-1k',
        ]);
        for (const model of data) expect(model.modality).toBe('image');
        expect(data[1].price_label).toContain('文本输入 $5 / 百万 token');
        expect(data[1].price_label).toContain('输出 $30 / 百万 token');
        expect(data[1].price_label).toContain('图片输入 $8 / 百万 token');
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
    it('associates an accepted task with its workspace and reads it using the original group on later visits', async () => {
        tasks.upsert.mockResolvedValue({ group: 'image', workspace_id: 'workspace' });
        fetchMock
            .mockResolvedValueOnce(imageCatalog())
            .mockResolvedValueOnce(Response.json({ data: { task_id: 'image_123' } }));
        expect((await callWorkspace('images/generations?async=true', { model: 'gpt-image-2-1k' })).status).toBe(200);
        expect(tasks.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: {
                    kind: 'image',
                    task_id: 'image_123',
                    user_id: account.id,
                    tenant_id: account.tenant_id,
                    group: 'image',
                    workspace_id: 'workspace',
                },
            }),
        );
        vi.mocked(getModelGroupMap).mockResolvedValue(new Map());
        tasks.findUnique.mockResolvedValue({ group: 'image', workspace_id: 'workspace' });
        for (let i = 0; i < 2; i++) {
            fetchMock.mockResolvedValueOnce(Response.json({ data: { task_id: 'image_123', status: 'IN_PROGRESS' } }));
            expect((await callWorkspace('images/tasks/image_123')).status).toBe(200);
        }
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'GET', 'GET']);
        expect(getOrCreateSystemToken).toHaveBeenLastCalledWith(account.id, 'image', account.tenant_id, true);
    });
    it('retains owner-scoped legacy task access and denies a mismatched workspace', async () => {
        tasks.findUnique.mockResolvedValueOnce({ group: 'image', workspace_id: 'other-workspace' });
        expect((await callWorkspace('images/tasks/image_123')).status).toBe(404);
        expect(fetchMock).not.toHaveBeenCalled();
        tasks.findUnique.mockResolvedValueOnce({ group: 'image', workspace_id: null });
        fetchMock.mockResolvedValueOnce(Response.json({ data: { task_id: 'image_123', status: 'IN_PROGRESS' } }));
        expect((await callWorkspace('images/tasks/image_123')).status).toBe(200);
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
    });
    it('preserves an unknown outcome and does not submit again after a task ownership conflict or lost response', async () => {
        tasks.upsert.mockResolvedValue({ group: 'image', workspace_id: 'other-workspace' });
        fetchMock
            .mockResolvedValueOnce(imageCatalog())
            .mockResolvedValueOnce(Response.json({ data: { task_id: 'image_123' } }));
        const result = await callWorkspace('images/generations?async=true', { model: 'gpt-image-2-1k' });
        expect(result.status).toBe(503);
        expect(await result.text()).toContain('image_123');
        fetchMock.mockResolvedValueOnce(imageCatalog()).mockRejectedValueOnce(new Error('connection closed'));
        expect((await callWorkspace('images/generations?async=true', { model: 'gpt-image-2-1k' })).status).toBe(502);
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'GET', 'POST']);
    });
    it('records one submission and allows poll-only recovery of an accepted ID after the response is lost', async () => {
        tasks.upsert.mockResolvedValue({ group: 'image', workspace_id: 'workspace' });
        fetchMock
            .mockResolvedValueOnce(imageCatalog())
            .mockResolvedValueOnce(
                Response.json({ data: { task_id: 'image_123' } }, { headers: { 'X-Oneapi-Request-Id': 'req-test' } }),
            );
        expect(
            (
                await callWorkspace('images/generations?async=true', {
                    model: 'gpt-image-2-1k',
                    studio_submission_id: submissionId,
                })
            ).status,
        ).toBe(200);
        expect(submissions.createMany).toHaveBeenCalledWith({
            data: {
                id: submissionId,
                user_id: account.id,
                tenant_id: account.tenant_id,
                workspace_id: 'workspace',
                kind: 'image',
                group: 'image',
            },
            skipDuplicates: true,
        });
        expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).not.toHaveProperty('studio_submission_id');
        expect(submissions.update).toHaveBeenCalledWith(
            expect.objectContaining({ data: { request_id: 'req-test', status_code: 200 } }),
        );
        expect(submissions.update).toHaveBeenCalledWith(expect.objectContaining({ data: { task_id: 'image_123' } }));
        submissions.findUnique.mockResolvedValue({
            workspace_id: 'workspace',
            kind: 'image',
            group: 'image',
            task_id: 'image_123',
            request_id: 'req-test',
            status_code: 200,
        });
        vi.mocked(getModelGroupMap).mockResolvedValue(new Map());
        expect(
            (
                await callWorkspace('images/generations?async=true', {
                    model: 'gpt-image-2-1k',
                    studio_submission_id: submissionId,
                })
            ).status,
        ).toBe(409);
        const recovered = await callWorkspace('studio-submissions/' + submissionId);
        expect(await recovered.json()).toEqual({
            kind: 'image',
            task_id: 'image_123',
            request_id: 'req-test',
            status_code: 200,
        });
        expect(submissions.findUnique).toHaveBeenCalledWith({
            where: { id_user_id_tenant_id: { id: submissionId, user_id: account.id, tenant_id: account.tenant_id } },
        });
        submissions.findUnique.mockResolvedValueOnce({ workspace_id: 'other-workspace' });
        expect((await callWorkspace('studio-submissions/' + submissionId)).status).toBe(404);
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
    });
    it('keeps a durable unknown outcome when the generation response cannot be received and refuses duplicate claims', async () => {
        const body = { model: 'gpt-image-2-1k', studio_submission_id: submissionId };
        fetchMock.mockResolvedValueOnce(imageCatalog()).mockRejectedValueOnce(new Error('connection closed'));
        const disconnected = await callWorkspace('images/generations?async=true', body);
        expect(disconnected.status).toBe(502);
        expect((await disconnected.json()).error.message).toContain('设置 → 账号与余额 → 消费记录');
        expect(disconnected.headers.has(outcomeHeader)).toBe(false);
        submissions.findUnique.mockResolvedValue({
            workspace_id: 'workspace',
            kind: 'image',
            group: 'image',
            task_id: null,
            request_id: null,
            status_code: null,
        });
        const existing = await callWorkspace('images/generations?async=true', body);
        expect(existing.status).toBe(409);
        expect(existing.headers.has(outcomeHeader)).toBe(false);
        expect(await (await callWorkspace('studio-submissions/' + submissionId)).json()).toEqual({
            kind: 'image',
            task_id: null,
            request_id: null,
            status_code: null,
        });
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
        expect(tasks.upsert).not.toHaveBeenCalled();
        submissions.findUnique.mockResolvedValue(null);
        submissions.createMany.mockResolvedValue({ count: 0 });
        fetchMock.mockResolvedValueOnce(imageCatalog());
        const concurrent = await callWorkspace('images/generations?async=true', body);
        expect(concurrent.status).toBe(409);
        expect(concurrent.headers.has(outcomeHeader)).toBe(false);
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'GET']);
    });
    it('returns an insufficient balance refusal from the normal model path without extra charged calls', async () => {
        const insufficient = { error: { message: '余额不足', code: 'insufficient_quota' } };
        fetchMock
            .mockResolvedValueOnce(imageCatalog())
            .mockResolvedValueOnce(Response.json(insufficient, { status: 429 }));
        const refused = await callWorkspace('images/generations?async=true', {
            model: 'gpt-image-2-1k',
            studio_submission_id: submissionId,
        });
        expect(refused.status).toBe(429);
        expect(refused.headers.get(outcomeHeader)).toBe('rejected');
        expect(await refused.json()).toEqual(insufficient);
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
        expect(tasks.upsert).not.toHaveBeenCalled();
        expect(submissions.update).toHaveBeenCalledWith(
            expect.objectContaining({ data: { request_id: null, status_code: 429 } }),
        );
        const row = { workspace_id: 'workspace', kind: 'image', request_id: null, status_code: 429 };
        submissions.findUnique.mockResolvedValueOnce({ ...row, task_id: null });
        const refusal = await callWorkspace('studio-submissions/' + submissionId);
        expect(await refusal.json()).toMatchObject({ task_id: null, status_code: 429, submission_outcome: 'rejected' });
        submissions.findUnique.mockResolvedValueOnce({ ...row, task_id: 'accepted_image' });
        const accepted = await callWorkspace('studio-submissions/' + submissionId);
        expect(await accepted.json()).not.toHaveProperty('submission_outcome');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    it.each([200, 408, 409, 499, 500, 503])(
        'preserves an unknown submission on HTTP %i without a task ID despite a spoofed outcome',
        async (status) => {
            fetchMock
                .mockResolvedValueOnce(imageCatalog())
                .mockResolvedValueOnce(
                    Response.json({ error: 'unknown' }, { status, headers: { [outcomeHeader]: 'not_submitted' } }),
                );
            const result = await callWorkspace('images/generations?async=true', {
                model: 'gpt-image-2-1k',
                studio_submission_id: submissionId,
            });
            expect(result.status).toBe(status === 200 ? 502 : status);
            expect(result.headers.has(outcomeHeader)).toBe(false);
            expect(submissions.update).toHaveBeenCalledWith(
                expect.objectContaining({ data: { request_id: null, status_code: status } }),
            );
            submissions.findUnique.mockResolvedValueOnce({
                workspace_id: 'workspace',
                kind: 'image',
                task_id: null,
                request_id: null,
                status_code: status,
            });
            const recovered = await callWorkspace('studio-submissions/' + submissionId);
            expect(await recovered.json()).toEqual({
                kind: 'image',
                task_id: null,
                request_id: null,
                status_code: status,
            });
            expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
        },
    );
    it.each(['direct', 'cached'])('serves a %s video preview using the original task group', async (source) => {
        const id = 'task_' + 'a'.repeat(32);
        const path = `videos/${id}/content`;
        const cachePath = `video-cache/${id}.mp4`;
        const bytes = new Uint8Array([0, 0, 0, 8, 102, 116, 121, 112]);
        tasks.findUnique.mockResolvedValue({ group: 'original-group', workspace_id: 'workspace' });
        if (source === 'cached') {
            fetchMock.mockResolvedValueOnce(Response.redirect(`${CUSTOMER_API_BASE_URL}/v1/${cachePath}`, 302));
        }
        fetchMock.mockResolvedValueOnce(new Response(bytes, { headers: { 'Content-Type': 'video/mp4' } }));

        const result = await callWorkspace(path);
        expect(result.status).toBe(200);
        expect(result.headers.get('content-type')).toBe('video/mp4');
        expect(result.headers.get('cache-control')).toBe('no-store');
        expect(new Uint8Array(await result.arrayBuffer())).toEqual(bytes);
        expect(getOrCreateSystemToken).toHaveBeenCalledWith(account.id, 'original-group', account.tenant_id, true);
        const paths = source === 'cached' ? [path, cachePath] : [path];
        expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual(
            paths.map((item) => [`http://localhost:3002/v1/${item}`, 'GET']),
        );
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

describe('studio audio and dynamic media settings', () => {
    const model = 'seed-audio-1.5';
    const path = 'audio/generations';
    const quote = { version: 1, mode: 'media', unit: 'cny_per_request', default_price: 0.3, resolution_prices: {} };
    const catalog = (billing_details: unknown) =>
        Response.json({ data: [{ id: model, silkroadai: { type: 'audio', pricing: { billing_details } } }] });
    beforeEach(() => {
        vi.mocked(getModelGroupMap).mockResolvedValue(new Map([[model, { group: 'audio' }]]));
    });
    it('binds the native audio task to the workspace, user and charged group and rejects duplicate submissions', async () => {
        tasks.upsert.mockResolvedValue({ group: 'audio', workspace_id: 'workspace' });
        fetchMock
            .mockResolvedValueOnce(catalog(quote))
            .mockResolvedValueOnce(Response.json({ id: 'task_audio', status: 'queued' }));
        const body = { model, prompt: 'test', studio_submission_id: submissionId };
        expect((await callWorkspace(path, body)).status).toBe(200);
        expect(tasks.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: {
                    kind: 'audio',
                    task_id: 'task_audio',
                    user_id: account.id,
                    tenant_id: account.tenant_id,
                    group: 'audio',
                    workspace_id: 'workspace',
                },
            }),
        );
        submissions.findUnique.mockResolvedValue({ workspace_id: 'workspace', task_id: 'task_audio', kind: 'audio' });
        expect((await callWorkspace(path, body)).status).toBe(409);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    it('blocks wrong billing modes before claiming a task and checks artifact type and workspace', async () => {
        fetchMock.mockResolvedValueOnce(catalog(perSecond));
        expect((await callWorkspace(path, { model, prompt: 'test', studio_submission_id: submissionId })).status).toBe(
            403,
        );
        expect(submissions.createMany).not.toHaveBeenCalled();
        const artifact = path + '/task_audio/artifacts/audio';
        tasks.findUnique.mockResolvedValueOnce({ group: 'audio', workspace_id: 'other' });
        expect((await callWorkspace(artifact)).status).toBe(404);
        tasks.findUnique.mockResolvedValue({ group: 'audio', workspace_id: 'workspace' });
        fetchMock.mockResolvedValueOnce(new Response('invalid', { headers: { 'content-type': 'video/mp4' } }));
        expect((await callWorkspace(artifact)).status).toBe(502);
        fetchMock.mockResolvedValueOnce(new Response('ID3', { headers: { 'content-type': 'audio/mpeg' } }));
        expect(await (await callWorkspace(artifact)).text()).toBe('ID3');
    });
});
