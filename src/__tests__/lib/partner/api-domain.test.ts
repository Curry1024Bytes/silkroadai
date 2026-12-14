import { expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { permitsApiHost } from '@/lib/partner/api-domain';
import { partnerForRequest, relayResponseOrigin } from '@/lib/partner/relay';
const mock = vi.hoisted(() => ({ identify: vi.fn(), user: vi.fn() }));
vi.mock('@/lib/customer-pricing/identity', () => ({ resolveCustomerPricingTokenIdentity: mock.identify }));
vi.mock('@/lib/db', () => ({ prisma: { user: { findUnique: mock.user } } }));
const platform = 'api.llmroute.club';
const domain = 'api.a.example';
const active = { tenant_id: 'a', domain, state: 'active', valid_until: new Date(2000) };
const old = { ...active, domain: 'old.example', state: 'retiring' };
const hosts = [active, old];
it('enforces expiry at the exact cutoff without locking out the owner or local system calls', () => {
    for (const h of [platform, old.domain]) {
        expect(permitsApiHost(h, hosts, false, false, 1999)).toBe(true);
        expect(permitsApiHost(h, hosts, false, false, 2000)).toBe(false);
    }
    expect(permitsApiHost(platform, hosts, true, false)).toBe(true);
    expect(permitsApiHost(platform, hosts, false, true)).toBe(false);
    expect(permitsApiHost('127.0.0.1', hosts, false, true)).toBe(true);
    expect(permitsApiHost('api.b.example', hosts, true, false)).toBe(false);
    expect(permitsApiHost(domain, [{ ...active, state: 'verified' }], true, false)).toBe(false);
});
it.each([
    ['/v1/models', 'authorization'],
    ['/v1/messages', 'x-api-key'],
    ['/v1beta/models/demo:generateContent', 'x-goog-api-key'],
    ['/api/v3/contents/generations/tasks', 'authorization'],
])('checks the real host and tenant before relaying %s', async (path, header) => {
    const req = (host: string) =>
        new NextRequest('https://localhost' + path, {
            headers: { host, [header]: 'sk-test', 'x-forwarded-host': domain },
        });
    mock.identify.mockResolvedValue({ userId: 'u', source: 'customer_key' });
    mock.user.mockResolvedValue({
        id: 'u',
        status: 'active',
        tenant_id: 'a',
        tenant: { status: 'active', api_domains: hosts },
    });
    const good = req('API.A.example:443');
    expect(await partnerForRequest(good)).toBeTruthy();
    expect(relayResponseOrigin(good)).toBe('https://' + domain);
    for (const h of ['api.b.example', platform, old.domain])
        await expect(partnerForRequest(req(h))).rejects.toMatchObject({ status: 403 });
    mock.identify.mockResolvedValue({ userId: 'u', source: 'system_hash' });
    const local = req('127.0.0.1:3002');
    expect(await partnerForRequest(local)).toBeTruthy();
    expect(relayResponseOrigin(local)).toBe('https://' + platform);
    mock.user.mockResolvedValue({ tenant_id: null });
    await expect(partnerForRequest(req(domain))).rejects.toMatchObject({ status: 403 });
    mock.identify.mockResolvedValue(null);
    await expect(partnerForRequest(req(domain))).rejects.toMatchObject({ status: 403 });
});
