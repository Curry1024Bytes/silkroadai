import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';

const mocks = vi.hoisted(() => ({
    admin: vi.fn(),
    preview: vi.fn(),
    apply: vi.fn(),
}));

vi.mock('@/lib/admin/auth', () => ({ resolveAdmin: mocks.admin }));
vi.mock('@/lib/admin-auth', () => ({ unauthorizedResponse: () => Response.json({}, { status: 401 }) }));
vi.mock('@/lib/admin/pricing-publish-lock', () => ({
    PricingPublishError: class PricingPublishError extends Error {
        code = 'pricing_publish_busy';
        status = 409;
    },
}));
vi.mock('@/lib/admin/global-model-retirement', () => ({
    GlobalModelRetirementError: class GlobalModelRetirementError extends Error {},
    previewGlobalModelRetirement: mocks.preview,
    applyGlobalModelRetirement: mocks.apply,
}));

import { POST } from './route';

function request(path = '/api/admin/models/model-1/global-retire', body: unknown = {}) {
    return new NextRequest(`http://test.invalid${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
}

describe('global model retirement route', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.admin.mockResolvedValue({ role: 'superadmin', tenant_id: PLATFORM_TENANT_ID });
        mocks.preview.mockResolvedValue({ preview_token: 'signed-preview' });
        mocks.apply.mockResolvedValue({ success: true });
    });

    it('defaults to read-only preview and requires explicit confirmation to apply', async () => {
        const previewResponse = await POST(request(), { params: Promise.resolve({ id: 'model-1' }) });
        expect(previewResponse.status).toBe(200);
        expect(await previewResponse.json()).toEqual({ dryRun: true, preview: { preview_token: 'signed-preview' } });
        expect(mocks.preview).toHaveBeenCalledWith('model-1');
        expect(mocks.apply).not.toHaveBeenCalled();

        const missingToken = await POST(request('/api/admin/models/model-1/global-retire?dryRun=false'), {
            params: Promise.resolve({ id: 'model-1' }),
        });
        expect(missingToken.status).toBe(400);
        expect(mocks.apply).not.toHaveBeenCalled();

        const applyResponse = await POST(
            request('/api/admin/models/model-1/global-retire?dryRun=false', { preview_token: 'signed-preview' }),
            { params: Promise.resolve({ id: 'model-1' }) },
        );
        expect(applyResponse.status).toBe(200);
        expect(mocks.apply).toHaveBeenCalledWith('model-1', 'signed-preview');
    });

    it('requires a platform superadmin and rejects unexpected request fields', async () => {
        mocks.admin.mockResolvedValueOnce(null);
        expect((await POST(request(), { params: Promise.resolve({ id: 'model-1' }) })).status).toBe(401);

        mocks.admin.mockResolvedValueOnce({ role: 'superadmin', tenant_id: 'another-tenant' });
        expect((await POST(request(), { params: Promise.resolve({ id: 'model-1' }) })).status).toBe(403);

        expect(
            (
                await POST(request('/api/admin/models/model-1/global-retire', { unexpected: true }), {
                    params: Promise.resolve({ id: 'model-1' }),
                })
            ).status,
        ).toBe(400);
        expect(mocks.preview).not.toHaveBeenCalled();
    });
});
