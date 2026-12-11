import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    getModelPricingConfigs,
    patchLLmRoutePricingScopes,
    patchModelPricingConfigs,
    putSaleRuleOption,
    type SaleRuleWritableOption,
} from '../client';

const fetchMock = vi.fn();
const firstModel = 'sd-2.5-官方版-480p';
const secondModel = 'sd-2.5-720P-novideo';
const pricing = {
    ModelRatio: 0,
    'billing_setting.plugin_billing_expr': {
        'aigas-seedance': 'tier("base", u("seconds") * 0.5)',
        other_plugin: 'tier("base", u("seconds") * 0.6)',
    },
};

function success(data: unknown) {
    return new Response(JSON.stringify({ success: true, data }));
}

beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('NEWAPI_ADMIN_TOKEN', 'admin-token');
    vi.stubEnv('NEWAPI_ADMIN_USER_ID', '1');
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe('native model pricing configuration', () => {
    it('reads requested model versions and complete configured drafts using repeated query parameters', async () => {
        fetchMock.mockResolvedValueOnce(
            success({
                entries: [
                    { model_name: secondModel, version: 'v2', configured: {} },
                    { model_name: firstModel, version: 'v1', configured: pricing, effective: { ModelRatio: 25 } },
                ],
            }),
        );
        await expect(getModelPricingConfigs([firstModel, secondModel])).resolves.toEqual([
            { model_name: firstModel, version: 'v1', pricing },
            { model_name: secondModel, version: 'v2', pricing: {} },
        ]);
        const [request, init] = fetchMock.mock.calls[0];
        const url = new URL(request);
        expect(url.pathname).toBe('/api/option/model_pricing');
        expect(url.searchParams.getAll('model')).toEqual([firstModel, secondModel]);
        expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' });
    });

    it('rejects a partial read rather than constructing a draft for a missing model', async () => {
        fetchMock.mockResolvedValueOnce(
            success({ entries: [{ model_name: firstModel, version: 'v1', configured: {} }] }),
        );
        await expect(getModelPricingConfigs([firstModel, secondModel])).rejects.toMatchObject({ status: 502 });
    });

    it('patches complete drafts with expected versions and rejects an incomplete acknowledgement', async () => {
        const changes = [
            { model_name: firstModel, expected_version: 'v1', pricing },
            { model_name: secondModel, expected_version: 'v2', pricing: {} },
        ];
        fetchMock.mockResolvedValueOnce(success({ updated_models: [secondModel, firstModel] }));
        await expect(patchModelPricingConfigs(changes)).resolves.toBeUndefined();
        const [request, init] = fetchMock.mock.calls[0];
        expect(new URL(request).pathname).toBe('/api/option/model_pricing');
        expect(init).toMatchObject({ method: 'PATCH', cache: 'no-store', redirect: 'error' });
        expect(JSON.parse(init.body)).toEqual({ changes });

        fetchMock.mockResolvedValueOnce(success({ updated_models: [firstModel] }));
        await expect(patchModelPricingConfigs(changes)).rejects.toMatchObject({
            status: 502,
            ambiguousSideEffect: true,
        });
    });

    it('preserves the new-api conflict response for concurrent edits', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ success: false, message: 'model pricing changed' }), { status: 409 }),
        );
        await expect(
            patchModelPricingConfigs([{ model_name: firstModel, expected_version: 'v1', pricing }]),
        ).rejects.toMatchObject({ status: 409 });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});

describe('LLmRoute pricing policy transport', () => {
    it('rejects whole-document pricing rule writes and preserves a scope-patch conflict for reconciliation', async () => {
        await expect(putSaleRuleOption('llmroute_pricing.rules' as SaleRuleWritableOption, '{}')).rejects.toThrow(
            'Unsupported sale-rule option',
        );
        expect(fetchMock).not.toHaveBeenCalled();
        const changes = [
            { section: 'groups' as const, key: 'partner', field: 'managed' as const, before: null, after: true },
        ];
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({ success: false, code: 'LLMROUTE_PRICING_SCOPE_CONFLICT', message: 'scope changed' }),
                { status: 409 },
            ),
        );
        await expect(patchLLmRoutePricingScopes(changes)).rejects.toMatchObject({
            status: 409,
            endpoint: 'PATCH /api/option/llmroute_pricing/scopes',
            payload: expect.objectContaining({ code: 'LLMROUTE_PRICING_SCOPE_CONFLICT' }),
        });
        const [request, init] = fetchMock.mock.calls[0];
        expect(new URL(request).pathname).toBe('/api/option/llmroute_pricing/scopes');
        expect(init.method).toBe('PATCH');
        expect(JSON.parse(init.body)).toEqual({ changes });
    });
});
