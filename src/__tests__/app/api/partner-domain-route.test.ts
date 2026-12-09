import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const mockResolveAdmin = vi.fn();
const mockTenantFindUnique = vi.fn();
const mockTenantFindFirst = vi.fn();
const mockTenantUpdate = vi.fn();
const mockClaimFindUnique = vi.fn();
const mockClaimFindFirst = vi.fn();
const mockClaimUpsert = vi.fn();
const mockClaimDelete = vi.fn();
const mockTx = vi.fn();
const mockLock = vi.fn();
const mockCheckPartnerDomain = vi.fn();

vi.mock('@/lib/admin/auth', () => ({ resolveAdmin: (...a: unknown[]) => mockResolveAdmin(...a) }));
vi.mock('@/lib/partner/onboarding', () => ({ checkPartnerDomain: (...a: unknown[]) => mockCheckPartnerDomain(...a) }));
vi.mock('@/lib/admin-auth', () => ({
    unauthorizedResponse: () => NextResponse.json({ error: '未授权' }, { status: 401 }),
}));
vi.mock('@/lib/db', () => {
    return {
        prisma: {
            tenant: {
                findUnique: (...a: unknown[]) => mockTenantFindUnique(...a),
                findFirst: (...a: unknown[]) => mockTenantFindFirst(...a),
                update: (...a: unknown[]) => mockTenantUpdate(...a),
            },
            partnerDomainClaim: {
                findUnique: (...a: unknown[]) => mockClaimFindUnique(...a),
                findFirst: (...a: unknown[]) => mockClaimFindFirst(...a),
                upsert: (...a: unknown[]) => mockClaimUpsert(...a),
                delete: (...a: unknown[]) => mockClaimDelete(...a),
            },
            $transaction: (...a: unknown[]) => mockTx(...a),
        },
    };
});
const mockResolveTxt = vi.fn();
const mockResolveCname = vi.fn();
vi.mock('dns/promises', () => ({
    default: {
        resolveTxt: (...a: unknown[]) => mockResolveTxt(...a),
        resolveCname: (...a: unknown[]) => mockResolveCname(...a),
    },
}));

import { GET, POST } from '@/app/api/partner/domain/route';

const TENANT = '11111111-2222-3333-4444-555555555555';
const PLATFORM = '00000000-0000-0000-0000-000000000001';

function req(method: string, body?: object) {
    return new NextRequest('https://x/api/partner/domain', {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    mockResolveAdmin.mockResolvedValue({ role: 'staff', tenant_id: TENANT, user: { id: 'u1' } });
    mockTenantFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        where.id === PLATFORM
            ? { primary_domain: 'llmroute.club', domains: ['llmroute.club', 'www.llmroute.club'] }
            : { primary_domain: 'old.example.com', domains: ['old.example.com'] },
    );
    mockTenantFindFirst.mockResolvedValue(null);
    mockClaimFindUnique.mockResolvedValue(null);
    mockClaimFindFirst.mockResolvedValue(null);
    mockClaimUpsert.mockImplementation(async ({ create }: { create: { domain: string; token: string } }) => create);
    mockClaimDelete.mockResolvedValue({});
    mockTx.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) =>
        work({
            $queryRaw: mockLock,
            tenant: { findUnique: mockTenantFindUnique, findFirst: mockTenantFindFirst, update: mockTenantUpdate },
            partnerDomainClaim: {
                findUnique: mockClaimFindUnique,
                findFirst: mockClaimFindFirst,
                upsert: mockClaimUpsert,
                delete: mockClaimDelete,
            },
        }),
    );
    mockTenantUpdate.mockImplementation(
        async ({ data }: { data: { primary_domain: string; domains: string[] } }) => data,
    );
    mockResolveTxt.mockResolvedValue([['abc']]);
    mockResolveCname.mockResolvedValue(['custom.llmroute.club.']);
    mockCheckPartnerDomain.mockResolvedValue(true);
});

describe('POST /api/partner/domain', () => {
    it('creates a pending claim with TXT and CNAME instructions instead of binding immediately', async () => {
        const res = await POST(req('POST', { domain: 'New.Example.com' }));
        const data = await res.json();
        expect(res.status).toBe(200);
        expect(mockTenantUpdate).not.toHaveBeenCalled();
        expect(mockLock).toHaveBeenCalledBefore(mockTenantFindFirst);
        expect(mockClaimUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { tenant_id: TENANT },
                create: expect.objectContaining({
                    domain: 'new.example.com',
                    token: expect.stringMatching(/^[0-9a-f]{32}$/),
                }),
            }),
        );
        expect(data.pending.txt).toMatchObject({ host: '_llmroute-verify.new.example.com', type: 'TXT' });
        expect(data.pending.cname).toMatchObject({ host: 'new.example.com', type: 'CNAME' });
    });

    it('reuses the existing TXT token when requesting the same pending domain', async () => {
        mockClaimFindUnique.mockResolvedValue({ domain: 'new.example.com', token: 'original-token' });
        const res = await POST(req('POST', { domain: 'NEW.Example.com.' }));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
            already_bound: false,
            pending: { domain: 'new.example.com', txt: { value: 'original-token' } },
        });
        expect(mockClaimUpsert).not.toHaveBeenCalled();
        expect(mockClaimDelete).not.toHaveBeenCalled();
    });

    it('returns the current bound domain without generating a new token', async () => {
        // A claim opened by another tenant before staff configured this domain does not unbind it.
        mockClaimFindFirst.mockResolvedValue({ tenant_id: 'other' });
        const res = await POST(req('POST', { domain: 'old.example.com' }));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ already_bound: true, pending: null });
        expect(mockClaimUpsert).not.toHaveBeenCalled();
        expect(mockTenantUpdate).not.toHaveBeenCalled();
    });

    it('rejects a new claim if another tenant already has a pending claim for that domain', async () => {
        mockClaimFindFirst.mockResolvedValue({ tenant_id: 'other' });
        const res = await POST(req('POST', { domain: 'new.example.com' }));
        expect(res.status).toBe(409);
        expect(mockClaimUpsert).not.toHaveBeenCalled();
    });

    it('cleans a redundant claim when requesting the already bound primary domain', async () => {
        mockClaimFindUnique.mockResolvedValue({ domain: 'old.example.com', token: 'redundant-token' });
        const res = await POST(req('POST', { domain: 'old.example.com' }));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ already_bound: true, pending: null });
        expect(mockClaimDelete).toHaveBeenCalledWith({ where: { tenant_id: TENANT } });
        expect(mockClaimUpsert).not.toHaveBeenCalled();
        expect(mockTenantUpdate).not.toHaveBeenCalled();
    });

    it('keeps a different pending domain when requesting the already bound primary domain', async () => {
        mockClaimFindUnique.mockResolvedValue({ domain: 'new.example.com', token: 'other-token' });
        const res = await POST(req('POST', { domain: 'old.example.com' }));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
            already_bound: true,
            pending: { domain: 'new.example.com', txt: { value: 'other-token' } },
        });
        expect(mockClaimUpsert).not.toHaveBeenCalled();
        expect(mockClaimDelete).not.toHaveBeenCalled();
    });

    it('rejects invalid, platform and already-used domains', async () => {
        expect((await POST(req('POST', { domain: 'not a domain' }))).status).toBe(400);
        expect((await POST(req('POST', { domain: 'llmroute.club' }))).status).toBe(409);
        mockTenantFindFirst.mockResolvedValue({ id: 'other' });
        expect((await POST(req('POST', { domain: 'taken.example.com' }))).status).toBe(409);
        expect(mockClaimUpsert).not.toHaveBeenCalled();
    });

    it('requires a partner tenant', async () => {
        mockResolveAdmin.mockResolvedValue({ role: 'staff', tenant_id: PLATFORM, user: { id: 'u1' } });
        expect((await POST(req('POST', { domain: 'x.example.com' }))).status).toBe(403);
    });
});

describe('POST /api/partner/domain — verify', () => {
    beforeEach(() => {
        mockClaimFindUnique.mockResolvedValue({ tenant_id: TENANT, domain: 'new.example.com', token: 'abc' });
    });

    it('fails when the TXT record does not match', async () => {
        mockResolveTxt.mockResolvedValue([['wrong']]);
        const data = await (await POST(req('POST', { action: 'verify' }))).json();
        expect(data).toMatchObject({ verified: false, txt_ok: false, txt_status: 'mismatch', txt_records: ['wrong'] });
        expect(mockTenantUpdate).not.toHaveBeenCalled();
        expect(mockClaimDelete).not.toHaveBeenCalled();
    });

    it.each([
        ['ENOTFOUND', 'missing'],
        ['ENODATA', 'missing'],
        ['ETIMEOUT', 'lookup_error'],
        ['ESERVFAIL', 'lookup_error'],
    ])('distinguishes a DNS %s error from a mismatched TXT value', async (code, status) => {
        mockResolveTxt.mockRejectedValue(Object.assign(new Error(code), { code }));
        const res = await POST(req('POST', { action: 'verify' }));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ verified: false, txt_status: status, txt_records: [] });
        expect(mockTenantUpdate).not.toHaveBeenCalled();
        expect(mockClaimDelete).not.toHaveBeenCalled();
    });

    it('reports an empty TXT answer as missing', async () => {
        mockResolveTxt.mockResolvedValue([]);
        const data = await (await POST(req('POST', { action: 'verify' }))).json();
        expect(data).toMatchObject({ verified: false, txt_status: 'missing', txt_records: [] });
    });

    it('removes a historical claim for the already bound primary domain without reporting a TXT match', async () => {
        mockClaimFindUnique.mockResolvedValue({ domain: 'old.example.com', token: 'new-token' });
        mockResolveTxt.mockResolvedValue([['original-token']]);
        const res = await POST(req('POST', { action: 'verify' }));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
            verified: false,
            txt_status: 'mismatch',
            already_bound: true,
            primary_domain: 'old.example.com',
            pending: null,
        });
        expect(mockTenantUpdate).not.toHaveBeenCalled();
        expect(mockClaimDelete).toHaveBeenCalledWith({ where: { tenant_id: TENANT } });
    });

    it('still validates cross-tenant ownership before removing a redundant claim', async () => {
        mockClaimFindUnique.mockResolvedValue({ domain: 'old.example.com', token: 'new-token' });
        mockResolveTxt.mockResolvedValue([['original-token']]);
        mockTenantFindFirst.mockResolvedValue({ id: 'other' });
        const res = await POST(req('POST', { action: 'verify' }));
        expect(res.status).toBe(409);
        expect(mockTenantUpdate).not.toHaveBeenCalled();
        expect(mockClaimDelete).not.toHaveBeenCalled();
    });

    it('binds the domain only after TXT ownership is proven, and drops the old primary', async () => {
        const res = await POST(req('POST', { action: 'verify' }));
        const data = await res.json();
        expect(data).toMatchObject({
            verified: true,
            txt_ok: true,
            txt_status: 'matched',
            cname_ok: true,
            primary_domain: 'new.example.com',
        });
        expect(mockTenantUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: TENANT },
                data: { primary_domain: 'new.example.com', domains: ['new.example.com'] },
            }),
        );
        expect(mockClaimDelete).toHaveBeenCalledWith({ where: { tenant_id: TENANT } });
    });

    it('keeps the CNAME advisory: a proxied domain without a resolvable CNAME still verifies', async () => {
        mockResolveCname.mockRejectedValue(new Error('ENODATA'));
        const data = await (await POST(req('POST', { action: 'verify' }))).json();
        expect(data).toMatchObject({ verified: true, cname_ok: false });
    });

    it('refuses a verified domain that another tenant already uses', async () => {
        mockTenantFindFirst.mockResolvedValue({ id: 'other' });
        expect((await POST(req('POST', { action: 'verify' }))).status).toBe(409);
        expect(mockTenantUpdate).not.toHaveBeenCalled();
    });

    it('keeps a replacement claim made during DNS verification', async () => {
        mockClaimFindUnique.mockResolvedValueOnce({ domain: 'new.example.com', token: 'abc' });
        mockClaimFindUnique.mockResolvedValueOnce({ domain: 'new.example.com', token: 'rotated' });

        const res = await POST(req('POST', { action: 'verify' }));

        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: 'claim_changed' });
        expect(mockTenantUpdate).not.toHaveBeenCalled();
        expect(mockClaimDelete).not.toHaveBeenCalled();
    });

    it('returns 400 without a pending claim', async () => {
        mockClaimFindUnique.mockResolvedValue(null);
        expect((await POST(req('POST', { action: 'verify' }))).status).toBe(400);
    });
});

describe('GET /api/partner/domain', () => {
    it('returns the bound domain plus the pending claim instructions', async () => {
        mockClaimFindUnique.mockResolvedValue({ tenant_id: TENANT, domain: 'new.example.com', token: 'tok' });
        const data = await (await GET(req('GET'))).json();
        expect(data).toMatchObject({
            primary_domain: 'old.example.com',
            pending: { domain: 'new.example.com', txt: { value: 'tok' } },
        });
    });

    it('hides a historical pending claim for the current primary domain without a write', async () => {
        mockClaimFindUnique.mockResolvedValue({ tenant_id: TENANT, domain: 'old.example.com', token: 'tok' });
        const data = await (await GET(req('GET'))).json();
        expect(data).toMatchObject({ primary_domain: 'old.example.com', pending: null });
        expect(mockClaimDelete).not.toHaveBeenCalled();
        expect(mockCheckPartnerDomain).not.toHaveBeenCalled();
    });
});

describe('POST /api/partner/domain — check_https', () => {
    it('checks the current tenant primary domain independently of a pending replacement', async () => {
        mockClaimFindUnique.mockResolvedValue({ domain: 'new.example.com', token: 'tok' });
        const res = await POST(req('POST', { action: 'check_https' }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ domain: 'old.example.com', https_ready: true });
        expect(mockCheckPartnerDomain).toHaveBeenCalledWith('old.example.com', TENANT);
        expect(mockClaimFindUnique).not.toHaveBeenCalled();
        expect(mockTenantUpdate).not.toHaveBeenCalled();
    });

    it('returns false when the bound domain does not pass the HTTPS check', async () => {
        mockCheckPartnerDomain.mockResolvedValue(false);
        const data = await (await POST(req('POST', { action: 'check_https' }))).json();
        expect(data).toEqual({ domain: 'old.example.com', https_ready: false });
    });

    it('does not run the HTTPS check when no domain has been bound', async () => {
        mockTenantFindUnique.mockResolvedValue({ primary_domain: null });
        const data = await (await POST(req('POST', { action: 'check_https' }))).json();
        expect(data).toEqual({ domain: null, https_ready: false });
        expect(mockCheckPartnerDomain).not.toHaveBeenCalled();
    });

    it('does not accept a domain from the caller', async () => {
        const res = await POST(req('POST', { action: 'check_https', domain: 'other.example.com' }));
        expect(res.status).toBe(400);
        expect(mockCheckPartnerDomain).not.toHaveBeenCalled();
    });
});
