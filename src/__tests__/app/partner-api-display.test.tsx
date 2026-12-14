import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { KeysSnippetsPanel } from '@/app/(authenticated)/keys/keys-snippets-panel';
import { DocsContent } from '@/app/docs/docs-content';
import { loadPlazaRuntime } from '@/app/models/runtime';
import { customerApiOrigin } from '@/lib/partner/api-domain';
import { currentApiOrigin, docsDisplay } from '@/lib/partner/display-api';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { CUSTOMER_API_BASE_URL } from '@/lib/public-config';

const findUnique = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', () => ({
    prisma: {
        tenant: { findUniqueOrThrow: async () => ({ brand_name: 'My Brand' }) },
        partnerApiDomain: { findUnique },
    },
}));

it('renders the active API origin consistently across customers, SDK examples and the catalog', async () => {
    findUnique.mockImplementation(({ where }) =>
        where.tenant_id_state.state === 'active' ? { domain: `api.${where.tenant_id_state.tenant_id}.example` } : null,
    );
    for (const id of ['alpha', 'beta']) {
        const origin = await customerApiOrigin(id);
        expect(origin).toBe(`https://api.${id}.example`);
        expect(await loadPlazaRuntime(id)).toMatchObject({ server_address: origin, system_name: 'My Brand' });
        for (const markup of [
            renderToStaticMarkup(<KeysSnippetsPanel origin={origin} />),
            renderToStaticMarkup(<DocsContent origin={origin} />),
            renderToStaticMarkup(<DocsContent origin={origin} embedded />),
        ]) {
            expect(markup).toContain(origin + '/v1/chat/completions');
            expect(markup).not.toContain('api.llmroute.club');
        }
    }
    findUnique.mockResolvedValue(null);
    expect(await customerApiOrigin('pending')).toBe(CUSTOMER_API_BASE_URL);
    expect(await customerApiOrigin(null)).toBe(CUSTOMER_API_BASE_URL);
});

it('uses partner brand, support and media origin in the customer docs', () => {
    const html = renderToStaticMarkup(
        <DocsContent
            origin="https://api.example.org"
            brand={{ brand_name: 'Example', support_email: 'help@example.org', support_wechat: null }}
        />,
    );
    expect(html).toContain('https://api.example.org/v1/assets/gen/');
    expect(html).toContain('mailto:help@example.org');
    expect(html).toContain('Example API');
    expect(html).not.toContain('llmroute.club');
});

const viewer = vi.hoisted(() => ({ host: vi.fn(), user: vi.fn(), tenant: vi.fn() }));
vi.mock('next/headers', () => ({ headers: viewer.host }));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser: viewer.user }));
vi.mock('@/lib/tenant/resolve', () => ({ resolveTenantByHost: viewer.tenant }));
vi.mock('@/lib/partner/model-pricing', () => ({ loadPartnerModelQuotes: vi.fn() }));
it('uses customer membership on the platform and the site tenant for anonymous partner visitors', async () => {
    findUnique.mockImplementation(({ where }) => ({ domain: 'api.' + where.tenant_id_state.tenant_id + '.example' }));
    viewer.host.mockResolvedValue(new Headers({ host: 'llmroute.club' }));
    viewer.tenant.mockResolvedValue({ id: PLATFORM_TENANT_ID });
    viewer.user.mockResolvedValue({ tenant_id: 'alpha' });
    expect(await currentApiOrigin()).toBe('https://api.alpha.example');
    viewer.user.mockResolvedValue(null);
    expect(await currentApiOrigin()).toBe(CUSTOMER_API_BASE_URL);
    viewer.host.mockResolvedValue(new Headers({ host: 'beta.example' }));
    viewer.tenant.mockResolvedValue({ id: 'beta' });
    expect(await docsDisplay()).toMatchObject({
        origin: 'https://api.beta.example',
        brand: { brand_name: 'My Brand' },
    });
    expect(viewer.tenant).toHaveBeenLastCalledWith('beta.example', true);
});
