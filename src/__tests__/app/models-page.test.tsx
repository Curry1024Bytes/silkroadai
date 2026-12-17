/** #558 page-shell regressions, adapted to the shared LLmRoute catalog and fail-closed identity. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

const mockLoadPlazaRuntime = vi.fn();
const mockLoadPlazaData = vi.fn();
const mockHeaders = vi.fn();
const mockCurrentUser = vi.fn();
const mockCurrentTenant = vi.fn();
const mockLoadPartnerPriceDisplay = vi.fn();
const mockResolveDisplayTenant = vi.fn();
const mockQualityVisibility = vi.fn();
vi.mock('@/app/models/runtime', () => ({ loadPlazaRuntime: (...args: unknown[]) => mockLoadPlazaRuntime(...args) }));
vi.mock('@/lib/models/plaza-data', () => ({ loadPlazaData: (...args: unknown[]) => mockLoadPlazaData(...args) }));
vi.mock('@/lib/model-quality/settings', () => ({ readQualityBoardVisibility: () => mockQualityVisibility() }));
vi.mock('@/lib/partner/display-pricing', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/partner/display-pricing')>()),
    loadPartnerPriceDisplay: (...args: unknown[]) => mockLoadPartnerPriceDisplay(...args),
}));
vi.mock('@/lib/tenant/resolve', () => ({
    resolveTenantByHost: (...args: unknown[]) => mockResolveDisplayTenant(...args),
    getCurrentTenant: () => mockCurrentTenant(),
}));
vi.mock('next/headers', () => ({ headers: () => mockHeaders() }));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser: (...args: unknown[]) => mockCurrentUser(...args) }));
vi.mock('@/app/models/plaza-loader', () => ({
    PlazaLoader: (props: {
        runtime: { price: number; server_address: string };
        embedded?: boolean;
        initialData: { data: { model_name: string }[] };
    }) => (
        <div
            data-testid="plaza-island"
            data-price={props.runtime.price}
            data-server={props.runtime.server_address}
            data-embedded={String(Boolean(props.embedded))}
        >
            {props.initialData.data.map((model) => model.model_name).join(',')}
        </div>
    ),
}));
import ModelsPage, { generateMetadata } from '@/app/models/page';
import WorkspaceModelsPage from '@/app/(authenticated)/workspace/models/page';
import PublicQualityPage from '@/app/models/quality/page';
import WorkspaceQualityPage from '@/app/(authenticated)/workspace/models/quality/page';
import { DEFAULT_PLAZA_RUNTIME } from '@newapi/lib/plaza-runtime';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';

beforeEach(() => {
    vi.clearAllMocks();
    mockLoadPlazaRuntime.mockResolvedValue(DEFAULT_PLAZA_RUNTIME);
    mockLoadPlazaData.mockResolvedValue({ data: [{ model_name: 'gpt-5.5' }], portal_snapshot: 1 });
    mockHeaders.mockResolvedValue(new Headers());
    mockCurrentUser.mockResolvedValue(null);
    mockLoadPartnerPriceDisplay.mockReset().mockResolvedValue(null);
    mockResolveDisplayTenant.mockReset().mockResolvedValue({ id: PLATFORM_TENANT_ID });
    mockCurrentTenant.mockResolvedValue({ id: PLATFORM_TENANT_ID, brand_name: 'LLmRoute' });
    mockQualityVisibility.mockResolvedValue(true);
});
afterEach(() => vi.restoreAllMocks());

describe('/models page shell', () => {
    it('renders the portal chrome and mounts the plaza island with the server-resolved runtime', async () => {
        const html = renderToString(await ModelsPage());
        expect(html).toContain('返回');
        expect(html).toContain('One route. Every model.');
        expect(html).toContain('data-testid="plaza-island"');
        expect(html).toContain('data-price="1"');
        expect(html).toContain('data-server="https://api.llmroute.club"');
        expect(mockLoadPlazaRuntime).toHaveBeenCalledTimes(1);
        expect(mockLoadPlazaData).toHaveBeenCalledWith(null, null);
    });
    it('declares 模型广场 metadata', async () => {
        const metadata = await generateMetadata();
        expect(metadata.title).toBe('模型广场 — LLmRoute');
        expect(metadata.description).toContain('模型');
    });
    it('uses the bound partner brand in the browser title', async () => {
        mockCurrentTenant.mockResolvedValueOnce({ id: 'tenant-partner', brand_name: '新天地' });
        const metadata = await generateMetadata();
        expect(metadata.title).toBe('模型广场 — 新天地');
    });
    it('still renders when the runtime loader falls back to defaults', async () => {
        const html = renderToString(await ModelsPage());
        expect(html).toContain(`data-price="${DEFAULT_PLAZA_RUNTIME.price}"`);
        expect(html).not.toContain('silkroadai.io');
    });
    it('keeps request-context failures closed instead of substituting public prices', async () => {
        mockHeaders.mockRejectedValueOnce(new Error('context unavailable'));
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const html = renderToString(await ModelsPage());
        expect(html).toContain('当前无法获取模型清单与价格');
        expect(mockLoadPlazaData).not.toHaveBeenCalled();
        expect(html).not.toContain('plaza-island');
    });
    it('passes the signed-in customer to the price loader and does not reuse it for guests', async () => {
        const user = { id: 'customer-a', newapi_user_id: 7, newapi_access_token: 'test' };
        mockHeaders.mockResolvedValueOnce(new Headers({ cookie: 'session=test' }));
        mockCurrentUser.mockResolvedValueOnce(user);
        await ModelsPage();
        expect(mockLoadPlazaData).toHaveBeenLastCalledWith(user, null);
        await ModelsPage();
        expect(mockLoadPlazaData).toHaveBeenLastCalledWith(null, null);
    });
    it('passes the real white-label Host and its empty price scope to the initial render', async () => {
        const partner = { tenantId: 'partner-1', openTiers: new Set() };
        mockHeaders.mockResolvedValueOnce(new Headers({ host: 'partner.test', cookie: 'session=test' }));
        mockResolveDisplayTenant.mockResolvedValueOnce({ id: partner.tenantId });
        mockLoadPartnerPriceDisplay.mockResolvedValueOnce(partner);
        mockLoadPlazaData.mockResolvedValueOnce({ data: [], portal_tiers: [] });
        const html = renderToString(await ModelsPage());
        expect(mockCurrentUser.mock.calls[0][0].headers.get('host')).toBe('partner.test');
        expect(mockLoadPartnerPriceDisplay).toHaveBeenCalledWith(partner.tenantId, { forOwner: false });
        expect(mockLoadPlazaData).toHaveBeenCalledWith(null, partner);
        expect(html).not.toContain('gpt-5.5');
        expect(html).not.toContain('自用价');
    });
    it.each([
        ['public', ModelsPage],
        ['workspace', WorkspaceModelsPage],
    ] as const)('renders the same retail quotes for owners and customers in the %s plaza', async (_, page) => {
        const partner = { tenantId: 'partner-1', forOwner: false };
        mockHeaders.mockResolvedValue(new Headers({ host: 'partner.test' }));
        mockResolveDisplayTenant.mockResolvedValue({
            id: partner.tenantId,
            partner_owner_id: 'owner',
            status: 'active',
        });
        mockLoadPartnerPriceDisplay.mockResolvedValue(partner);
        for (const id of ['owner', 'customer']) {
            const user = { id, tenant_id: partner.tenantId };
            mockCurrentUser.mockResolvedValueOnce(user);
            const html = renderToString(await page());
            expect(mockLoadPartnerPriceDisplay).toHaveBeenLastCalledWith(user.tenant_id, { forOwner: false });
            expect(mockLoadPlazaData).toHaveBeenLastCalledWith(user, partner);
            if (id === 'owner') expect(html).toContain('当前展示店铺零售价');
            else expect(html).not.toContain('自用价');
        }
    });
    it('does not mount an old public quote after the dedicated price loader fails', async () => {
        mockLoadPlazaData.mockRejectedValueOnce(new Error('Cannot verify dedicated customer price'));
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const html = renderToString(await ModelsPage());
        expect(html).toContain('当前无法获取模型清单与价格');
        expect(html).not.toContain('plaza-island');
    });
    it('renders empty-data state without inventing models', async () => {
        mockLoadPlazaData.mockResolvedValueOnce({ data: [] });
        const html = renderToString(await ModelsPage());
        expect(html).toContain('plaza-island');
        expect(html).not.toContain('gpt-5.5');
    });
});
describe('<WorkspaceModelsPage /> SSR', () => {
    it('renders the same plaza and tariffs without public-page chrome', async () => {
        const html = renderToString(await WorkspaceModelsPage());
        expect(html).toContain('data-embedded="true"');
        expect(html).toContain('gpt-5.5');
        expect(html).not.toContain('One route. Every model.');
        expect(html).not.toContain('返回');
    });
});

describe('quality board visibility', () => {
    it('hides both catalog links and rejects direct quality-page requests while disabled', async () => {
        mockQualityVisibility.mockResolvedValue(false);
        const [publicCatalog, workspaceCatalog] = await Promise.all([ModelsPage(), WorkspaceModelsPage()]);
        expect(renderToString(publicCatalog)).not.toContain('href="/models/quality"');
        expect(renderToString(workspaceCatalog)).not.toContain('href="/workspace/models/quality"');
        await expect(PublicQualityPage()).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
        await expect(WorkspaceQualityPage()).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
    });

    it('shows the corresponding catalog links again once enabled', async () => {
        const [publicCatalog, workspaceCatalog, publicBoard, workspaceBoard] = await Promise.all([
            ModelsPage(),
            WorkspaceModelsPage(),
            PublicQualityPage(),
            WorkspaceQualityPage(),
        ]);
        expect(renderToString(publicCatalog)).toContain('href="/models/quality"');
        expect(renderToString(workspaceCatalog)).toContain('href="/workspace/models/quality"');
        expect(renderToString(publicBoard)).toContain('href="/models"');
        expect(renderToString(workspaceBoard)).toContain('href="/workspace/models"');
    });
});
