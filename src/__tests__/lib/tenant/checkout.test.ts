import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { getPartnerCheckoutOrigin } from '@/lib/tenant/checkout';

const resolveTenantByHost = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tenant/resolve', async (importActual) => ({
    ...(await importActual<typeof import('@/lib/tenant/resolve')>()),
    resolveTenantByHost,
}));

beforeEach(() => {
    resolveTenantByHost.mockReset();
    resolveTenantByHost.mockResolvedValue({
        id: 'partner-a',
        status: 'active',
        primary_domain: 'shop.example.com',
        domains: ['shop.example.com'],
    });
});

describe('getPartnerCheckoutOrigin', () => {
    it('returns the canonical HTTPS origin for the order tenant', async () => {
        await expect(getPartnerCheckoutOrigin('Shop.Example.com.:443', 'partner-a')).resolves.toBe(
            'https://shop.example.com',
        );
        expect(resolveTenantByHost).toHaveBeenCalledWith('shop.example.com');
    });

    it('rejects a different tenant and a suspended partner', async () => {
        await expect(getPartnerCheckoutOrigin('shop.example.com', 'partner-b')).resolves.toBeUndefined();
        resolveTenantByHost.mockResolvedValue({ id: 'partner-a', status: 'suspended' });
        await expect(getPartnerCheckoutOrigin('shop.example.com', 'partner-a')).resolves.toBeUndefined();
    });

    it('rejects arbitrary URLs and return origins for platform orders', async () => {
        await expect(getPartnerCheckoutOrigin('shop.example.com/path', 'partner-a')).resolves.toBeUndefined();
        await expect(getPartnerCheckoutOrigin('shop.example.com', PLATFORM_TENANT_ID)).resolves.toBeUndefined();
        expect(resolveTenantByHost).not.toHaveBeenCalled();
    });

    it('rejects an origin that is no longer explicitly bound to the tenant', async () => {
        await expect(getPartnerCheckoutOrigin('old.example.com', 'partner-a')).resolves.toBeUndefined();
    });
});
