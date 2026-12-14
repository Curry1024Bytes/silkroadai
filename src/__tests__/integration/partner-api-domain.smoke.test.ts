/** Requires an isolated local PostgreSQL with the partner API migration and a platform tenant. */
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { GET, POST } from '@/app/api/partner/api-domain/route';
import { customerApiOrigin } from '@/lib/partner/api-domain';
import { CUSTOMER_API_BASE_URL } from '@/lib/public-config';
import { findOtherTenantUsingDomains, withTenantDomainWrite } from '@/lib/tenant/domain-write';

const mock = vi.hoisted(() => ({ dns: vi.fn(), https: vi.fn() }));
vi.mock('node:dns/promises', () => ({ default: { resolveTxt: mock.dns } }));
vi.mock('@/lib/partner/onboarding', () => ({ checkPartnerDomain: mock.https }));
vi.mock('@/lib/admin/auth', () => ({
    resolveAdmin: async (req: NextRequest) => ({
        tenant_id: req.headers.get('test-id'),
        user: { id: req.headers.get('test-owner'), status: 'active' },
    }),
}));

const enabled =
    process.env.PARTNER_DOMAIN_FIXTURE === 'local' &&
    /^postgresql:\/\/postgres@127\.0\.0\.1:\d+\/postgres$/.test(process.env.DATABASE_URL ?? '');
it.runIf(enabled)(
    'serializes competing TXT claims and switches displayed origins only after a successful HTTPS check',
    async () => {
        const a = randomUUID(),
            b = randomUUID();
        const domain = 'api.example.test';
        const request = (id: string, action?: string, host = domain, owner = id) =>
            new NextRequest('http://localhost/api/partner/api-domain', {
                method: action ? 'POST' : 'GET',
                headers: { 'test-id': id, 'test-owner': owner },
                body: action ? JSON.stringify({ action, domain: host }) : undefined,
            });
        const info = async (id: string) => (await GET(request(id))).json();
        await prisma.$executeRaw`INSERT INTO tenants(id,partner_owner_id,primary_domain) VALUES (${a}::uuid,${a}::uuid,'site.example.test'),(${b}::uuid,${b}::uuid,'other.example.test')`;
        try {
            expect((await POST(request(a, 'claim', domain, b))).status).toBe(403);
            for (const host of ['api.llmroute.club', 'site.example.test', 'other.example.test'])
                expect((await POST(request(a, 'claim', host))).status).toBe(409);
            for (const id of [a, b]) expect((await POST(request(id, 'claim'))).status).toBe(200);
            mock.dns.mockResolvedValue([]);
            expect((await POST(request(a, 'verify'))).status).toBe(409);
            mock.dns.mockResolvedValue([[(await info(a)).pending.txt], [(await info(b)).pending.txt]]);
            const result = await Promise.all([a, b].map((id) => POST(request(id, 'verify'))));
            expect(result.map((r) => r.status).sort()).toEqual([200, 409]);
            const winner = result[0].ok ? a : b;
            expect(await withTenantDomainWrite((tx) => findOtherTenantUsingDomains(tx, [domain], winner))).toEqual({
                id: winner,
            });
            mock.https.mockResolvedValue(false);
            expect((await POST(request(winner, 'activate'))).status).toBe(409);
            expect(await customerApiOrigin(winner)).toBe(CUSTOMER_API_BASE_URL);
            mock.https.mockImplementationOnce(async () => {
                await prisma.$executeRaw`UPDATE tenants SET partner_owner_id=${null}::uuid WHERE id=${winner}::uuid`;
                return true;
            });
            expect((await POST(request(winner, 'activate'))).status).toBe(403);
            await prisma.$executeRaw`UPDATE tenants SET partner_owner_id=${winner}::uuid WHERE id=${winner}::uuid`;
            mock.https.mockResolvedValue(true);
            expect((await POST(request(winner, 'activate'))).status).toBe(200);
            expect(await customerApiOrigin(winner)).toBe('https://' + domain);
            const replacement = 'api2.example.test';
            expect((await POST(request(winner, 'claim', replacement))).status).toBe(200);
            mock.dns.mockResolvedValue([[(await info(winner)).pending.txt]]);
            expect((await POST(request(winner, 'verify', replacement))).status).toBe(200);
            expect(await customerApiOrigin(winner)).toBe('https://' + domain);
            expect((await POST(request(winner, 'activate', replacement))).status).toBe(200);
            expect(await info(winner)).toMatchObject({
                origin: 'https://' + replacement,
                previous: { origin: 'https://' + domain },
                pending: null,
            });
            const other = winner === a ? b : a;
            await prisma.partnerApiDomain.updateMany({
                where: { tenant_id: winner },
                data: { valid_until: new Date(0) },
            });
            const occupied = (name: string) =>
                withTenantDomainWrite((tx) => findOtherTenantUsingDomains(tx, [name], winner));
            expect(await occupied(replacement)).toEqual({ id: winner });
            expect(await occupied(domain)).toBeNull();
            mock.dns.mockResolvedValue([[(await info(other)).pending.txt]]);
            expect((await POST(request(other, 'verify'))).status).toBe(200);
            await prisma.partnerApiDomain.update({ where: { domain }, data: { valid_until: new Date(0) } });
            expect(await occupied(domain)).toBeNull();
            expect((await POST(request(winner, 'claim'))).status).toBe(200);
            expect(await customerApiOrigin(winner)).toBe('https://' + replacement);
        } finally {
            await prisma.$executeRaw`DELETE FROM tenants WHERE id IN (${a}::uuid,${b}::uuid)`;
        }
    },
);
