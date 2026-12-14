import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    identify: vi.fn(),
    keys: vi.fn(),
    user: vi.fn(),
    token: vi.fn(),
    taskLookup: vi.fn(),
    nativeUser: vi.fn(),
    tier: vi.fn(),
    quote: vi.fn(),
    route: vi.fn(),
    relayToken: vi.fn(),
    reserve: vi.fn(),
    record: vi.fn(),
    reconcile: vi.fn(),
    fetch: vi.fn(),
}));

vi.mock('@/lib/customer-pricing/identity', () => ({ resolveCustomerPricingTokenIdentity: mocks.identify }));
vi.mock('@/lib/customer-pricing/request-guard', () => ({
    hasCustomerPricingOriginTask: () => false,
    fetchWithCustomerPricingAdmission: (_req: unknown, url: string, init: RequestInit) => fetch(url, init),
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        newApiToken: { findMany: mocks.keys },
        user: { findUnique: mocks.user },
        partnerRequest: { findFirst: mocks.taskLookup },
    },
}));
vi.mock('@/lib/newapi/client', () => ({
    getTokenForCustomer: mocks.token,
    getUser: mocks.nativeUser,
    getOption: async () => 'true',
    NewApiTokenSchema: { parse: (value: unknown) => value },
}));
vi.mock('@/lib/models/machine-catalog', () => ({ loadPartnerMachineCatalog: vi.fn() }));
vi.mock('@/lib/partner/tiers', () => ({ listCustomerTierGroups: mocks.tier }));
vi.mock('@/lib/partner/model-pricing', () => ({ resolvePartnerModelPrice: mocks.quote }));
vi.mock('@/lib/partner/native-route', () => ({
    ensurePartnerNativeRoute: mocks.route,
    PARTNER_BILLING_GROUP: /^pp-/,
    PARTNER_SEEDANCE_TASK_PATH: '/v1/partner/tasks',
}));
vi.mock('@/lib/partner/relay-token', () => ({ getPartnerRelayToken: mocks.relayToken }));
vi.mock('@/lib/partner/operating-ledger', () => ({
    reservePartnerRequest: mocks.reserve,
    recordPartnerUpstreamResponse: mocks.record,
}));
vi.mock('@/lib/partner/reconcile', () => ({ reconcilePartnerRequest: mocks.reconcile }));
vi.mock('@/lib/partner/owner-identity', () => ({ resolvePartnerOwnerRelayIdentity: vi.fn() }));

import { partnerUserGroup } from '@/lib/partner/group';
import { partnerModelResponse, partnerRelayError, partnerRelayFetch } from '@/lib/partner/relay';

const tenantId = '11111111-2222-3333-4444-555555555555';
const model = 'vision-model';
const tierKey = 'vision-tier';
const sourceGroup = 'Vision';
const billingGroup = 'pp-vision';
const base = process.env.NEWAPI_BASE_URL || 'http://localhost:3000';

function componentQuote(imageInput: number, imageCacheRead: number | null = null) {
    return {
        model,
        basis: 'native',
        wholesaleRatio: 1,
        basePrices: [
            { key: 'input', unit: 'million_tokens', amount: 2 },
            { key: 'output', unit: 'million_tokens', amount: 4 },
            { key: 'image_input', unit: 'million_tokens', amount: imageInput },
            ...(imageCacheRead === null
                ? []
                : [{ key: 'image_cache_read', unit: 'million_tokens', amount: imageCacheRead }]),
        ],
    };
}

function relay(path: string, body: Record<string, unknown> | FormData | Blob) {
    const url = new URL(path, base).href;
    const headers = new Headers({ authorization: 'Bearer sk-customer' });
    const request = new NextRequest(url, { headers, method: 'POST' });
    const outgoingBody = body instanceof FormData || body instanceof Blob ? body : JSON.stringify(body);
    return partnerRelayFetch(request, url, { headers, method: 'POST', body: outgoingBody });
}

const imageRequests = [
    {
        name: 'OpenAI chat image_url',
        path: '/v1/chat/completions',
        body: {
            model,
            max_tokens: 64,
            messages: [
                { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.test/a.png' } }] },
            ],
        },
    },
    {
        name: 'OpenAI Responses input_image file reference',
        path: '/v1/responses',
        body: {
            model,
            max_output_tokens: 64,
            input: [{ role: 'user', content: [{ type: 'input_image', file_id: 'file_123' }] }],
        },
    },
    {
        name: 'Anthropic messages image block',
        path: '/v1/messages',
        body: {
            model,
            max_tokens: 64,
            messages: [
                {
                    role: 'user',
                    content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }],
                },
            ],
        },
    },
    {
        name: 'Gemini inline_data image',
        path: '/v1beta/models/vision-model:generateContent',
        body: {
            generationConfig: { maxOutputTokens: 64 },
            contents: [{ parts: [{ inline_data: { mime_type: 'image/png', data: 'AA==' } }] }],
        },
    },
    {
        name: 'Gemini camelCase inlineData image',
        path: '/v1beta/models/vision-model:generateContent',
        body: {
            generationConfig: { maxOutputTokens: 64 },
            contents: [{ parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }] }],
        },
    },
    {
        name: 'Gemini file_data image reference',
        path: '/v1beta/models/vision-model:generateContent',
        body: {
            generationConfig: { maxOutputTokens: 64 },
            contents: [{ parts: [{ file_data: { mime_type: 'image/png', file_uri: 'https://example.test/a.png' } }] }],
        },
    },
    {
        name: 'Gemini cached content reference',
        path: '/v1beta/models/vision-model:generateContent',
        body: { generationConfig: { maxOutputTokens: 64 }, cachedContent: 'cachedContents/123' },
    },
    {
        name: 'image generation extension with an input image URL',
        path: '/v1/images/generations',
        body: { model, prompt: 'edit this', image_url: 'https://example.test/a.png', n: 1 },
    },
];

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('fetch', mocks.fetch);
    mocks.identify.mockResolvedValue({
        tokenId: 2,
        userId: 'customer',
        tierKey,
        source: 'customer_key',
        keyStatus: 'active',
    });
    mocks.user.mockResolvedValue({
        id: 'customer',
        status: 'active',
        email: 'customer@example.test',
        tenant_id: tenantId,
        newapi_user_id: 7,
        newapi_access_token: 'customer-access-token',
        tenant: {
            id: tenantId,
            status: 'active',
            partner_owner_id: 'owner',
            prepaid_balance_cny: { lte: () => false },
            partner_reserved_cny: 0,
            price_revision: 17,
            partner_price_sync_pending: false,
        },
    });
    mocks.token.mockResolvedValue({
        id: 2,
        user_id: 7,
        status: 1,
        group: sourceGroup,
        expired_time: -1,
        unlimited_quota: true,
    });
    mocks.nativeUser.mockResolvedValue({ id: 7, status: 1, role: 1, group: partnerUserGroup(tenantId), quota: 1000 });
    mocks.tier.mockResolvedValue([{ key: tierKey, newapi_group: sourceGroup }]);
    mocks.quote.mockResolvedValue(componentQuote(0));
    mocks.route.mockResolvedValue({ billingGroup });
    mocks.relayToken.mockResolvedValue({ key: 'sk-native', tokenId: 9, name: 'native' });
    mocks.reserve.mockResolvedValue('reserved');
    mocks.reconcile.mockResolvedValue(undefined);
    mocks.fetch.mockImplementation(async () => Response.json({ ok: true }));
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('partner API key authentication', () => {
    it.each(['disabled', 'expired'])(
        'returns 401 for a locally %s key without reading the native token',
        async (status) => {
            const { resolveCustomerPricingTokenIdentity } = await vi.importActual<
                typeof import('@/lib/customer-pricing/identity')
            >('@/lib/customer-pricing/identity');
            mocks.identify.mockImplementation(resolveCustomerPricingTokenIdentity);
            mocks.keys.mockResolvedValue([{ user_id: 'customer', tier: tierKey, newapi_token_id: 2, status }]);
            const req = new NextRequest(new URL('/v1/models', base), {
                headers: { authorization: 'Bearer sk-customer' },
            });
            const response = await partnerModelResponse(req).catch(partnerRelayError);
            expect(response?.status).toBe(401);
            expect(await response?.json()).toMatchObject({ error: { code: 'invalid_api_key' } });
            expect(mocks.keys).toHaveBeenCalledWith(
                expect.objectContaining({ select: expect.objectContaining({ status: true }) }),
            );
            await expect(relay('/v1/messages', { model, max_tokens: 64, messages: [] })).rejects.toMatchObject({
                status: 401,
            });
            expect(mocks.token).not.toHaveBeenCalled();
            expect(mocks.reserve).not.toHaveBeenCalled();
            expect(mocks.fetch).not.toHaveBeenCalled();
        },
    );

    it('keeps a native token lookup failure as 503 for an active key', async () => {
        mocks.token.mockRejectedValue(new Error('Native token service unavailable'));
        const req = new NextRequest(new URL('/v1/models', base), { headers: { authorization: 'Bearer sk-customer' } });
        const response = await partnerModelResponse(req).catch(partnerRelayError);
        expect(response?.status).toBe(503);
        expect(await response?.json()).toMatchObject({ error: { code: 'partner_relay_unavailable' } });
    });
});

describe('partner component-token image input guard', () => {
    it.each(imageRequests)('rejects $name before creating a route or reservation', async ({ path, body }) => {
        mocks.quote.mockResolvedValue(componentQuote(12));

        await expect(relay(path, body)).rejects.toMatchObject({ status: 503 });

        expect(mocks.route).not.toHaveBeenCalled();
        expect(mocks.relayToken).not.toHaveBeenCalled();
        expect(mocks.reserve).not.toHaveBeenCalled();
        expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it('rejects a positive image_cache_read rate even when image_input is zero', async () => {
        mocks.quote.mockResolvedValue(componentQuote(0, 1));

        await expect(
            relay('/v1/chat/completions', {
                model,
                messages: [
                    {
                        role: 'user',
                        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }],
                    },
                ],
            }),
        ).rejects.toMatchObject({ status: 503 });
        expect(mocks.reserve).not.toHaveBeenCalled();
        expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it('rejects image-edit requests and multipart image File values before reservation', async () => {
        mocks.quote.mockResolvedValue(componentQuote(12));
        const editForm = new FormData();
        editForm.set('model', model);
        editForm.set('prompt', 'edit this');
        await expect(relay('/v1/images/edits', editForm)).rejects.toMatchObject({ status: 503 });

        const uploadForm = new FormData();
        uploadForm.set('model', model);
        uploadForm.append('reference', new File([new Uint8Array([1, 2, 3])], 'reference.png', { type: 'image/png' }));
        await expect(relay('/v1/images/generations', uploadForm)).rejects.toMatchObject({ status: 503 });

        expect(mocks.reserve).not.toHaveBeenCalled();
        expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it('rejects opaque multipart files and nested vendor image payloads before reservation', async () => {
        mocks.quote.mockResolvedValue(componentQuote(12));
        const opaqueForm = new FormData();
        opaqueForm.set('model', model);
        opaqueForm.append(
            'asset',
            new File([new Uint8Array([1, 2, 3])], 'asset.bin', { type: 'application/octet-stream' }),
        );
        await expect(relay('/v1/chat/completions', opaqueForm)).rejects.toMatchObject({ status: 503 });

        await expect(
            relay('/v1/chat/completions', {
                model,
                max_tokens: 64,
                provider_payload: { attachments: [{ media: { mimeType: 'image/avif', data: 'AA==' } }] },
            }),
        ).rejects.toMatchObject({ status: 503 });

        expect(mocks.reserve).not.toHaveBeenCalled();
        expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it('fails closed for an opaque body when the model has a positive image rate', async () => {
        mocks.quote.mockResolvedValue(componentQuote(12));

        await expect(relay('/v1beta/models/vision-model:generateContent', new Blob(['opaque']))).rejects.toMatchObject({
            status: 503,
        });
        expect(mocks.reserve).not.toHaveBeenCalled();
        expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it('allows text-only requests for a vision model with image rates', async () => {
        mocks.quote.mockResolvedValue(componentQuote(12, 1));

        await expect(
            relay('/v1/chat/completions', {
                model,
                max_tokens: 64,
                messages: [{ role: 'user', content: 'hello' }],
            }),
        ).resolves.toMatchObject({ ok: true });

        expect(mocks.reserve).toHaveBeenCalledOnce();
        expect(mocks.fetch).toHaveBeenCalledOnce();
    });

    it('allows multimodal-format bodies when image component rates are zero', async () => {
        mocks.quote.mockResolvedValue(componentQuote(0, 0));

        await expect(
            relay('/v1/chat/completions', {
                model,
                max_tokens: 64,
                messages: [
                    {
                        role: 'user',
                        content: [{ type: 'image_url', image_url: { url: 'https://example.test/a.png' } }],
                    },
                ],
            }),
        ).resolves.toMatchObject({ ok: true });

        expect(mocks.reserve).toHaveBeenCalledOnce();
        expect(mocks.fetch).toHaveBeenCalledOnce();
    });

    it.each([
        {
            name: 'OpenAI Chat Completions',
            path: '/v1/chat/completions',
            body: { model, max_completion_tokens: 64, messages: [{ role: 'user', content: 'hello' }] },
        },
        {
            name: 'OpenAI Completions',
            path: '/v1/completions',
            body: { model, max_tokens: 64, prompt: 'hello' },
        },
        {
            name: 'OpenAI Responses',
            path: '/v1/responses',
            body: { model, max_output_tokens: 64, input: 'hello' },
        },
        {
            name: 'Anthropic Messages',
            path: '/v1/messages',
            body: { model, max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] },
        },
        {
            name: 'Gemini generateContent',
            path: '/v1beta/models/vision-model:generateContent',
            body: { generationConfig: { maxOutputTokens: 64 }, contents: [{ parts: [{ text: 'hello' }] }] },
        },
    ])('accepts an explicit output limit for $name', async ({ path, body }) => {
        await expect(relay(path, body)).resolves.toMatchObject({ ok: true });
        expect(mocks.route).toHaveBeenCalledOnce();
        expect(mocks.reserve).toHaveBeenCalledOnce();
        expect(mocks.fetch).toHaveBeenCalledOnce();
    });

    it.each([
        { path: '/v1/chat/completions', body: { model, messages: [{ role: 'user', content: 'hello' }] } },
        { path: '/v1/completions', body: { model, prompt: 'hello' } },
        { path: '/v1/responses', body: { model, input: 'hello' } },
        { path: '/v1/messages', body: { model, messages: [{ role: 'user', content: 'hello' }] } },
        {
            path: '/v1beta/models/vision-model:generateContent',
            body: { contents: [{ parts: [{ text: 'hello' }] }] },
        },
    ])('rejects token-priced generation without a protocol-specific output limit on $path', async ({ path, body }) => {
        await expect(relay(path, body)).rejects.toMatchObject({ status: 400 });
        expect(mocks.route).not.toHaveBeenCalled();
        expect(mocks.reserve).not.toHaveBeenCalled();
        expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it.each([
        { path: '/v1/chat/completions', body: { model, max_tokens: 0, messages: [] } },
        { path: '/v1/responses', body: { model, max_output_tokens: 1.5, input: 'hello' } },
        { path: '/v1/messages', body: { model, max_tokens: '64', messages: [] } },
        {
            path: '/v1beta/models/vision-model:generateContent',
            body: { generationConfig: { maxOutputTokens: -1 }, contents: [] },
        },
    ])('rejects a non-positive-integer output limit on $path', async ({ path, body }) => {
        await expect(relay(path, body)).rejects.toMatchObject({ status: 400 });
        expect(mocks.route).not.toHaveBeenCalled();
        expect(mocks.reserve).not.toHaveBeenCalled();
        expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it.each([
        { path: '/v1/chat/completions', body: { model, n: 2, max_tokens: 64, messages: [] } },
        { path: '/v1/completions', body: { model, best_of: 2, max_tokens: 64, prompt: 'hello' } },
        { path: '/v1/chat/completions/', body: { model, n: 2, max_tokens: 64, messages: [] } },
        {
            path: '/v1beta/models/vision-model:generateContent',
            body: { generationConfig: { candidateCount: 2, maxOutputTokens: 64 }, contents: [] },
        },
        {
            path: '/v1beta/models/vision-model:generateContent',
            body: { generation_config: { candidate_count: 2, max_output_tokens: 64 }, contents: [] },
        },
    ])('rejects multiple generated candidates on $path', async ({ path, body }) => {
        await expect(relay(path, body)).rejects.toMatchObject({ status: 400 });
        expect(mocks.route).not.toHaveBeenCalled();
        expect(mocks.reserve).not.toHaveBeenCalled();
        expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it.each([
        {
            path: '/v1/images/generations',
            body: { model, prompt: 'a landscape', n: 1 },
        },
        {
            path: '/v1/responses',
            body: { model, max_output_tokens: 64, input: 'draw a landscape', tools: [{ type: 'image_generation' }] },
        },
        {
            path: '/v1beta/models/vision-model:generateContent',
            body: {
                generationConfig: { maxOutputTokens: 64, responseModalities: ['TEXT', 'IMAGE'] },
                contents: [{ parts: [{ text: 'draw a landscape' }] }],
            },
        },
    ])('fails closed when a token-priced request generates images on $path', async ({ path, body }) => {
        await expect(relay(path, body)).rejects.toMatchObject({ status: 503 });
        expect(mocks.route).not.toHaveBeenCalled();
        expect(mocks.reserve).not.toHaveBeenCalled();
        expect(mocks.fetch).not.toHaveBeenCalled();
    });
});

describe('partner fixed image resolution relay', () => {
    beforeEach(() => {
        mocks.quote.mockResolvedValue({
            model,
            basis: 'image_resolution',
            wholesaleRatio: 0.7,
            nativeBaseRateCny: 0.05,
            basePrices: [],
            condition: '2k',
        });
    });

    it('uses the explicit resolution and image count in admission and reservation', async () => {
        await relay('/v1/images/generations', { model, size: '2048x2048', n: 3 });
        expect(mocks.quote).toHaveBeenCalledWith(expect.objectContaining({ resolution: '2048x2048' }));
        expect(mocks.reserve).toHaveBeenCalledWith(expect.objectContaining({ estimateCny: expect.closeTo(0.105, 8) }));
        expect(mocks.fetch).toHaveBeenCalledOnce();
    });

    it('accepts a multipart edit when the group supplied a default 1K quote', async () => {
        mocks.quote.mockResolvedValue({
            model,
            basis: 'image_resolution',
            wholesaleRatio: 0.7,
            nativeBaseRateCny: 0.05,
            basePrices: [],
            condition: '1k',
        });
        const form = new FormData();
        form.set('model', model);
        await relay('/v1/images/edits', form);
        expect(mocks.quote).toHaveBeenCalledWith(expect.objectContaining({ resolution: undefined }));
        expect(mocks.reserve).toHaveBeenCalledWith(expect.objectContaining({ estimateCny: expect.closeTo(0.035, 8) }));
        expect(mocks.fetch).toHaveBeenCalledOnce();
    });

    it('rejects duplicate multipart sizing before funding or upstream submission', async () => {
        const form = new FormData();
        form.set('model', model);
        form.append('size', '1K');
        form.append('size', '2K');
        await expect(relay('/v1/images/edits', form)).rejects.toMatchObject({ status: 400 });
        expect(mocks.reserve).not.toHaveBeenCalled();
        expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it('rejects fixed image models on text endpoints or invalid quantities', async () => {
        await expect(relay('/v1/chat/completions', { model, size: '2K' })).rejects.toMatchObject({ status: 400 });
        await expect(relay('/v1/images/generations', { model, size: '2K', n: 1.5 })).rejects.toMatchObject({
            status: 400,
        });
        expect(mocks.reserve).not.toHaveBeenCalled();
    });
});

describe('partner AIGAS audio task relay', () => {
    const audioModel = 'seed-audio-1.5';
    const audioPrice = 2.178;

    beforeEach(() => {
        mocks.quote.mockResolvedValue({
            model: audioModel,
            basis: 'native',
            wholesaleRatio: 1.98 / audioPrice,
            retailRatio: 1,
            nativeRetailGroupRatio: 1,
            nativeWholesaleGroupRatio: 1.98 / audioPrice,
            basePrices: [{ key: 'call', unit: 'call', amount: audioPrice }],
        });
    });

    it('admits a single fixed-price audio task and reserves the wholesale estimate', async () => {
        mocks.fetch.mockResolvedValue(
            new Response(JSON.stringify({ id: 'task_audio_123' }), {
                status: 200,
                headers: { 'content-type': 'application/json', 'x-oneapi-request-id': 'audio-request-123' },
            }),
        );

        const response = await relay('/v1/audio/generations', {
            model: audioModel,
            prompt: 'A short test sound',
        });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ id: 'task_audio_123' });
        expect(mocks.reserve).toHaveBeenCalledWith(
            expect.objectContaining({ quote: expect.objectContaining({ model: audioModel }), estimateCny: 1.98 }),
        );
        expect(mocks.record).toHaveBeenCalledWith('reserved', expect.any(Response), true);
    });

    it('routes task status and artifact reads through the task owner relay token', async () => {
        mocks.taskLookup.mockResolvedValue({
            task_id: 'task_audio_123',
            user_id: 'customer',
            tenant_id: tenantId,
            newapi_user_id: 7,
            owner_call: false,
            group_key: tierKey,
            billing_group: 'pp-audio',
            model: audioModel,
        });

        const path = '/v1/audio/generations/task_audio_123/artifacts/audio';
        const target = new URL(path, base);
        const request = new NextRequest(target, {
            headers: { authorization: 'Bearer sk-customer' },
            method: 'GET',
        });
        const response = await partnerRelayFetch(request, target.href, { method: 'GET' });

        expect(response.status).toBe(200);
        expect(mocks.taskLookup).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ task_id: 'task_audio_123' }) }),
        );
        expect(mocks.relayToken).toHaveBeenCalledWith(
            { userId: 7, accessToken: 'customer-access-token' },
            'pp-audio',
            audioModel,
        );
        expect(mocks.fetch).toHaveBeenCalledWith(
            target.href,
            expect.objectContaining({ headers: expect.any(Headers), redirect: 'error' }),
        );
        const fetchHeaders = mocks.fetch.mock.calls.at(-1)?.[1]?.headers as Headers;
        expect(fetchHeaders.get('authorization')).toBe('Bearer sk-native');
    });
});
