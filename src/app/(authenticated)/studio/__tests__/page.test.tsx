import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { getCurrentUser } from '@/lib/auth/session';
import { getLocale } from '@/lib/i18n/server';
import { getCurrentTenant } from '@/lib/tenant/resolve';
import { getToonflowConfig, getToonflowEntry } from '@/lib/toonflow/access';
import StudioPage from '../page';

let host = '';
vi.mock('next/headers', () => ({ headers: async () => new Headers({ host }) }));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser: vi.fn() }));
vi.mock('@/lib/i18n/server', () => ({ getLocale: vi.fn(), getMessages: vi.fn() }));
vi.mock('@/lib/tenant/resolve', () => ({ getCurrentTenant: vi.fn() }));
vi.mock('@/lib/toonflow/access', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/toonflow/access')>()),
    getToonflowConfig: vi.fn(),
    getToonflowEntry: vi.fn(),
}));

const user = {
    id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    tenant_id: null,
    status: 'active',
    role: 'customer',
} as NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;

beforeEach(() => {
    vi.clearAllMocks();
    host = 'portal.example.test';
    vi.mocked(getCurrentUser).mockResolvedValue(user);
    vi.mocked(getCurrentTenant).mockResolvedValue({ id: PLATFORM_TENANT_ID, status: 'active' } as Awaited<
        ReturnType<typeof getCurrentTenant>
    >);
    vi.mocked(getToonflowConfig).mockReturnValue({ portalHost: host, portalOrigin: 'https://' + host } as NonNullable<
        ReturnType<typeof getToonflowConfig>
    >);
    vi.mocked(getToonflowEntry).mockReturnValue({ state: 'unavailable' });
    vi.mocked(getLocale).mockResolvedValue('zh');
});

describe('/studio', () => {
    it('offers only a deliberate POST launch when the account has access', async () => {
        vi.mocked(getToonflowEntry).mockReturnValue({ state: 'ready', href: '/api/toonflow/launch' });

        const html = renderToStaticMarkup(await StudioPage());
        expect(getToonflowEntry).toHaveBeenCalledWith(user.id, PLATFORM_TENANT_ID);
        expect(html).toContain('进入创作工作台');
        const form = html.match(/<form [^>]+>/)?.[0];
        expect(form).toContain('action="/api/toonflow/launch"');
        expect(form).toContain('method="post"');
        expect(form).toContain('target="_blank"');
        expect(form).toContain('rel="noopener"');
        expect(html).toContain('<button type="submit"');
        expect(html).not.toContain('href="/api/toonflow/launch"');
    });

    it('displays a localized message without a launch action for an unavailable account', async () => {
        vi.mocked(getLocale).mockResolvedValue('en');

        const html = renderToStaticMarkup(await StudioPage());
        expect(html).toContain('Creative Studio is unavailable for this account.');
        expect(html).not.toContain('/api/toonflow/launch');
    });

    it('does not request a launch entry for a white-label Portal visit', async () => {
        vi.mocked(getCurrentTenant).mockResolvedValue({ id: 'white-label-tenant' } as Awaited<
            ReturnType<typeof getCurrentTenant>
        >);

        const html = renderToStaticMarkup(await StudioPage());
        expect(getToonflowEntry).not.toHaveBeenCalled();
        expect(html).toContain('当前账号暂未开通创作台。');
        expect(html).not.toContain('/api/toonflow/launch');
    });

    it('does not offer a launch on a noncanonical host', async () => {
        host = 'www.portal.example.test';

        const html = renderToStaticMarkup(await StudioPage());
        expect(getToonflowEntry).not.toHaveBeenCalled();
        expect(html).not.toContain('/api/toonflow/launch');
    });
});
