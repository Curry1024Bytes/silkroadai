import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, PATCH } from '@/app/api/partner/brand/route';
import { GET as getAsset } from '@/app/assets/partner-logos/[tenantId]/[filename]/route';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { LOGO_MAX_BYTES } from '@/lib/partner/logo-policy';
import { sweepUnusedPartnerLogos } from '@/lib/partner/logo-storage';

const { resolveAdmin, tenant } = vi.hoisted(() => ({
    resolveAdmin: vi.fn(),
    tenant: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn() },
}));
vi.mock('@/lib/admin/auth', () => ({ resolveAdmin }));
vi.mock('@/lib/admin-auth', () => ({ unauthorizedResponse: () => new Response(null, { status: 401 }) }));
vi.mock('@/lib/db', () => ({ prisma: { tenant } }));
vi.mock('@/lib/public-config', () => ({ BRAND_SITE_URL: 'https://llmroute.club' }));

const tenantId = randomUUID();
const api = 'https://partner.example.org/api/partner/brand';
let root: string;
let brand: { logo_url: string | null; brand_name: string };

function patch(body: object | FormData) {
    return PATCH(
        new NextRequest(api, {
            method: 'PATCH',
            ...(body instanceof FormData
                ? { body }
                : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
        }),
    );
}

function upload(logo: File, fields: object = {}) {
    const data = new FormData();
    data.set('brand', JSON.stringify(fields));
    data.set('logo', logo);
    return data;
}

async function file(format: 'png' | 'jpeg' | 'webp' = 'png', width = 1800, height = 600) {
    const bytes = await sharp({ create: { width, height, channels: 4, background: '#11223380' } })
        .toFormat(format)
        .toBuffer();
    return new File([new Uint8Array(bytes)], 'original.' + format, { type: `image/${format}` });
}

function asset(url: string, owner = tenantId) {
    return getAsset(new Request(url), {
        params: Promise.resolve({ tenantId: owner, filename: url.split('/').pop()! }),
    });
}

beforeEach(async () => {
    vi.resetAllMocks();
    root = await mkdtemp(join(tmpdir(), 'brand-test-'));
    vi.stubEnv('PARTNER_LOGO_DIR', root);
    brand = { brand_name: 'Old', logo_url: 'https://old.example.org/logo.png' };
    resolveAdmin.mockResolvedValue({ tenant_id: tenantId });
    tenant.findUnique.mockImplementation(({ where }) => (where.id === tenantId ? brand : null));
    tenant.findMany.mockImplementation(() => [brand]);
    tenant.update.mockImplementation(({ data }) => (brand = { ...brand, ...data }));
});
afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
});

describe('partner brand', () => {
    it('checks staff and tenant scope before accepting upload data', async () => {
        resolveAdmin
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ tenant_id: PLATFORM_TENANT_ID })
            .mockResolvedValueOnce({ tenant_id: null });
        for (const status of [401, 403, 403]) expect((await patch(new FormData())).status).toBe(status);
        expect(resolveAdmin).toHaveBeenCalledWith(expect.any(NextRequest), 'staff');
        expect(tenant.update).not.toHaveBeenCalled();
        expect(await readdir(root)).toEqual([]);
    });

    it.each(['png', 'jpeg', 'webp'] as const)(
        'publishes only the re-encoded %s under the authenticated tenant',
        async (format) => {
            const response = await patch(upload(await file(format), { brand_name: 'New', tenant_id: randomUUID() }));
            expect(response.status).toBe(200);
            expect(brand.logo_url).toMatch(
                new RegExp(`^https://llmroute\\.club/assets/partner-logos/${tenantId}/[a-f0-9-]{36}\\.webp$`),
            );
            expect(tenant.update).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: { id: tenantId },
                    data: { brand_name: 'New', logo_url: brand.logo_url },
                }),
            );
            expect(await (await GET(new NextRequest(api))).json()).toEqual({ brand });
            const result = await asset(brand.logo_url!);
            expect(result.status).toBe(200);
            expect(result.headers.get('content-type')).toBe('image/webp');
            const metadata = await sharp(await result.arrayBuffer()).metadata();
            expect(metadata).toMatchObject({ format: 'webp', width: 1024 });
            if (format !== 'jpeg') expect(metadata.hasAlpha).toBe(true);
            expect((await asset(brand.logo_url!, randomUUID())).status).toBe(404);
            expect((await asset('https://example.org/not-an-image')).status).toBe(404);
        },
    );

    it('trims solid-color whitespace around an uploaded logo before publishing it', async () => {
        const logo = await sharp({
            create: { width: 800, height: 400, channels: 3, background: '#ffffff' },
        })
            .composite([
                {
                    input: await sharp({
                        create: { width: 320, height: 80, channels: 3, background: '#1357a6' },
                    })
                        .png()
                        .toBuffer(),
                    left: 240,
                    top: 160,
                },
            ])
            .png()
            .toBuffer();
        const response = await patch(
            upload(new File([new Uint8Array(logo)], 'padded-logo.png', { type: 'image/png' })),
        );
        expect(response.status).toBe(200);
        const stored = await asset(brand.logo_url!);
        const metadata = await sharp(await stored.arrayBuffer()).metadata();
        expect(metadata).toMatchObject({ width: 320, height: 80 });
    });

    it('rejects invalid files, mismatched types, oversized dimensions, malformed forms and conflicting fields before writing', async () => {
        const png = await file();
        const duplicate = upload(png);
        duplicate.append('logo', png);
        for (const data of [
            upload(new File(['not an image'], 'a.png', { type: 'image/png' })),
            upload(new File([png], 'a.jpg', { type: 'image/jpeg' })),
            upload(new File([], 'a.png', { type: 'image/png' })),
            upload(await file('png', 4097, 4096)),
            upload(png, { logo_url: null }),
            upload(png, { brand_name: '  ' }),
            duplicate,
        ])
            expect((await patch(data)).status).toBe(400);
        for (const size of [LOGO_MAX_BYTES + 1, LOGO_MAX_BYTES + 20_000]) {
            const tooLarge = new File([new Uint8Array(size)], 'a.png', { type: 'image/png' });
            expect((await patch(upload(tooLarge))).status).toBe(413);
        }
        expect(tenant.update).not.toHaveBeenCalled();
        expect(await readdir(root)).toEqual([]);
    });

    it('keeps external HTTPS links and supports clearing a logo without a file', async () => {
        expect((await patch({ logo_url: 'http://example.org/logo.png' })).status).toBe(400);
        expect((await patch({ logo_url: 'https://example.org/logo.png' })).status).toBe(200);
        expect(brand.logo_url).toBe('https://example.org/logo.png');
        expect((await patch({ logo_url: null })).status).toBe(200);
        expect(brand.logo_url).toBeNull();
    });

    it('leaves settings intact if storage fails', async () => {
        const path = join(root, 'not-a-directory');
        await writeFile(path, '');
        vi.stubEnv('PARTNER_LOGO_DIR', path);
        expect((await patch(upload(await file(), { brand_name: 'Changed' }))).status).toBe(503);
        expect(tenant.update).not.toHaveBeenCalled();
    });

    it('retains a committed upload when the database response is lost and resolves concurrent replacements', async () => {
        const png = await file();
        tenant.update.mockImplementationOnce(({ data }) => {
            brand = { ...brand, ...data };
            throw new Error('commit response lost');
        });
        expect((await patch(upload(png))).status).toBe(503);
        const later = Date.now() + 25 * 3600_000;
        await sweepUnusedPartnerLogos(later);
        expect((await asset(brand.logo_url!)).status).toBe(200);
        const saves = await Promise.all([patch(upload(png)), patch(upload(png))]);
        expect(saves.map((response) => response.status)).toEqual([200, 200]);
        await sweepUnusedPartnerLogos(later);
        expect(await readdir(join(root, tenantId))).toEqual([brand.logo_url!.split('/').pop()]);
    });

    it('keeps the last committed image across failures and reclaims only unreferenced managed files after the grace period', async () => {
        const png = await file();
        await patch(upload(png));
        const old = brand.logo_url!;
        tenant.update.mockRejectedValueOnce(new Error('db'));
        expect((await patch(upload(png))).status).toBe(503);
        expect((await asset(old)).status).toBe(200);
        await patch(upload(png));
        const current = brand.logo_url!;
        expect((await asset(old)).status).toBe(404);
        expect((await patch({ logo_url: old })).status).toBe(400);
        const dir = join(root, tenantId);
        await writeFile(join(dir, 'unrelated.txt'), '');
        await sweepUnusedPartnerLogos();
        expect(await readdir(dir)).toHaveLength(4);
        const later = Date.now() + 25 * 3600_000;
        await sweepUnusedPartnerLogos(later);
        expect((await readdir(dir)).sort()).toEqual([current.split('/').pop(), 'unrelated.txt'].sort());
        expect((await asset(current)).status).toBe(200);
        await patch({ logo_url: null });
        expect((await asset(current)).status).toBe(404);
        await sweepUnusedPartnerLogos(later);
        expect(await readdir(dir)).toEqual(['unrelated.txt']);
    });
});
