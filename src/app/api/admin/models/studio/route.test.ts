import { NextRequest } from 'next/server';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { defaultProfile } from '@/lib/toonflow/capabilities';
import { GET, PUT } from './route';
const { admin, settings, meta } = vi.hoisted(() => ({
    admin: vi.fn(),
    settings: { findMany: vi.fn(), createMany: vi.fn(), updateMany: vi.fn() },
    meta: vi.fn(),
}));
vi.mock('@/lib/admin/auth', () => ({ resolveAdmin: admin }));
vi.mock('@/lib/admin-auth', () => ({ unauthorizedResponse: () => new Response(null, { status: 401 }) }));
vi.mock('@/lib/models/machine-catalog', () => ({ loadCatalogMeta: meta }));
vi.mock('@/lib/db', () => ({
    prisma: {
        studioModelSetting: settings,
        catalogModel: {
            findMany: async () =>
                ['demo-video-1', 'demo-video-2'].map((slug) => ({
                    slug,
                    enabled: true,
                    upstream_map: { tier: [1] },
                    modality: 'chat',
                    pricing_draft: false,
                })),
        },
    },
}));
const slug = 'demo-video-1';
const policy = { mode: 'custom', profile: defaultProfile('video'), prefix: 'demo-video-' };
const request = (data = {}) =>
    new NextRequest('https://localhost/api/admin/models/studio', {
        method: 'PUT',
        body: JSON.stringify({ slug, revision: 0, policy, preview: true, ...data }),
    });
beforeEach(() => {
    vi.clearAllMocks();
    admin.mockResolvedValue({});
    settings.findMany.mockResolvedValue([]);
    meta.mockResolvedValue(
        new Map([
            [
                slug,
                {
                    pricesByTier: new Map([
                        [
                            'tier',
                            {
                                billing_details: {
                                    version: 1,
                                    mode: 'media',
                                    unit: 'cny_per_second',
                                    resolution_prices: { '720p': 1 },
                                    default_price: null,
                                },
                            },
                        ],
                    ]),
                },
            ],
        ]),
    );
});
describe('studio configuration API', () => {
    it('requires a platform superadmin for both operations', async () => {
        admin.mockResolvedValue(null);
        expect((await GET(request())).status).toBe(401);
        expect((await PUT(request())).status).toBe(401);
        expect(admin).toHaveBeenCalledWith(expect.anything(), 'superadmin');
        expect(settings.findMany).not.toHaveBeenCalled();
    });
    it('previews only priced sizes without saving or calling generation', async () => {
        expect(await (await PUT(request())).json()).toEqual({ priced: ['720p'] });
        meta.mockResolvedValue(new Map());
        expect((await PUT(request({ preview: false }))).status).toBe(400);
        expect(settings.createMany).not.toHaveBeenCalled();
        expect(settings.updateMany).not.toHaveBeenCalled();
    });
    it('detects insert and update conflicts, checks the revision and preserves disabled settings', async () => {
        settings.createMany.mockResolvedValue({ count: 0 });
        expect((await PUT(request({ preview: false }))).status).toBe(409);
        settings.findMany.mockResolvedValue([{ slug, revision: 1, policy }]);
        expect((await PUT(request({ preview: false }))).status).toBe(409);
        expect(settings.updateMany).not.toHaveBeenCalled();
        settings.updateMany.mockResolvedValue({ count: 0 });
        expect((await PUT(request({ preview: false, revision: 1 }))).status).toBe(409);
        settings.updateMany.mockResolvedValue({ count: 1 });
        expect((await PUT(request({ preview: false, revision: 1, policy: { mode: 'off' } }))).status).toBe(200);
        expect(settings.updateMany).toHaveBeenLastCalledWith({
            where: { slug, revision: 1 },
            data: { revision: { increment: 1 }, policy: { ...policy, mode: 'off' } },
        });
    });
    it('rejects conflicting prefixes and cross-media copies', async () => {
        settings.findMany.mockResolvedValue([{ slug: 'demo-video-2', revision: 1, policy }]);
        expect((await PUT(request())).status).toBe(409);
        expect((await PUT(request({ policy: { mode: 'custom', profile: defaultProfile('audio') } }))).status).toBe(400);
    });
});
