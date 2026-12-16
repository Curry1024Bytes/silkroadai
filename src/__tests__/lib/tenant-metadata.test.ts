import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { BRAND_SITE_URL } from '@/lib/public-config';

const { getCurrentTenant } = vi.hoisted(() => ({ getCurrentTenant: vi.fn() }));
vi.mock('@/lib/tenant/resolve', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/tenant/resolve')>()),
    getCurrentTenant,
}));

import { applyTenantBrandToTitle, tenantIconOrigin, tenantIconUrl, tenantPageTitle } from '@/lib/tenant/metadata';

const platform = { id: PLATFORM_TENANT_ID, brand_name: 'LLmRoute' };
const partner = { id: 'tenant-id', brand_name: '新天地' };
const fullTenant = {
    primary_domain: 'www.partner.example',
    domains: ['partner.example', 'www.partner.example'],
    logo_url: 'https://llmroute.club/assets/partner-logos/tenant/logo.webp',
    updated_at: new Date('2026-12-16T00:00:00Z'),
};

beforeEach(() => vi.clearAllMocks());

describe('tenant page titles', () => {
    it('preserves platform titles exactly', () => {
        expect(applyTenantBrandToTitle('概览 — LLmRoute', platform)).toBe('概览 — LLmRoute');
    });

    it('replaces the platform suffix and appends the partner name when needed', () => {
        expect(applyTenantBrandToTitle('概览 — LLmRoute', partner)).toBe('概览 — 新天地');
        expect(applyTenantBrandToTitle('LLmRoute · One key, 200+ AI models', partner)).toBe(
            '新天地 · One key, 200+ AI models',
        );
        expect(applyTenantBrandToTitle('API Keys', partner)).toBe('API Keys — 新天地');
        expect(applyTenantBrandToTitle('客户 — 新天地', partner)).toBe('客户 — 新天地');
    });

    it('uses the current request tenant for generated metadata', async () => {
        getCurrentTenant.mockResolvedValue(partner);
        await expect(tenantPageTitle('概览 — LLmRoute')).resolves.toBe('概览 — 新天地');
    });
});

describe('tenant favicon origin', () => {
    it('keeps the favicon URL on the requesting tenant host, not metadataBase', () => {
        const requestHeaders = new Headers({ host: 'www.partner.example', 'x-forwarded-proto': 'https' });
        expect(tenantIconOrigin(fullTenant, requestHeaders)).toBe('https://www.partner.example');
        expect(tenantIconUrl(fullTenant, requestHeaders, 64)).toMatch(
            /^https:\/\/www\.partner\.example\/tenant-icon\?size=64&v=2026-12-16T00%3A00%3A00\.000Z$/,
        );
    });

    it('does not reflect an unbound Host header into metadata', () => {
        const requestHeaders = new Headers({
            host: 'evil.example',
            'x-forwarded-host': 'www.partner.example',
            'x-forwarded-proto': 'https',
        });
        expect(tenantIconOrigin(fullTenant, requestHeaders)).toBe(BRAND_SITE_URL);
    });

    it('preserves a safe local dev port but rejects a user-info Host injection', () => {
        expect(tenantIconOrigin(fullTenant, new Headers({ host: 'localhost:3002' }))).toBe('http://localhost:3002');
        expect(tenantIconOrigin(fullTenant, new Headers({ host: 'localhost:3002@evil.example' }))).toBe(BRAND_SITE_URL);
    });
});
