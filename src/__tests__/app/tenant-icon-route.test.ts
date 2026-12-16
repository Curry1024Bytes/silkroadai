import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getCurrentTenant, readPartnerLogo } = vi.hoisted(() => ({
    getCurrentTenant: vi.fn(),
    readPartnerLogo: vi.fn(),
}));
vi.mock('@/lib/tenant/resolve', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/tenant/resolve')>()),
    getCurrentTenant,
}));
vi.mock('@/lib/partner/logo-storage', () => ({ readPartnerLogo }));
vi.mock('@/lib/public-config', () => ({ BRAND_SITE_URL: 'https://llmroute.club' }));

import { GET } from '@/app/tenant-icon/route';

const tenantId = 'f0691ffb-3f75-41d7-8930-290c7f18e83b';
const logoId = '7b38d7ad-f51c-4836-aba4-a88b1b344cd8';

beforeEach(() => {
    vi.clearAllMocks();
    getCurrentTenant.mockResolvedValue({
        id: tenantId,
        logo_url: `https://llmroute.club/assets/partner-logos/${tenantId}/${logoId}.webp`,
    });
});

describe('tenant icon route', () => {
    it('renders only the active uploaded logo as a transparent, correctly sized PNG', async () => {
        const uploadedLogo = await sharp({
            create: { width: 40, height: 10, channels: 4, background: '#1244aa' },
        })
            .webp()
            .toBuffer();
        readPartnerLogo.mockResolvedValue(uploadedLogo);

        const response = await GET(new Request('https://www.partner.example/tenant-icon?size=180'));

        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('image/png');
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect(response.headers.get('vary')).toBe('Host');
        expect(readPartnerLogo).toHaveBeenCalledWith(tenantId, `${logoId}.webp`);
        const rendered = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
        expect(rendered.width).toBe(180);
        expect(rendered.height).toBe(180);
    });

    it('falls back to the platform icon when no tenant logo is configured', async () => {
        getCurrentTenant.mockResolvedValue({ id: tenantId, logo_url: null });

        const response = await GET(new Request('https://www.partner.example/tenant-icon'));

        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('image/png');
        expect(readPartnerLogo).not.toHaveBeenCalled();
        const rendered = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
        expect(rendered.width).toBe(64);
        expect(rendered.height).toBe(64);
    });

    it('does not read an external logo URL as a server-side resource', async () => {
        getCurrentTenant.mockResolvedValue({
            id: tenantId,
            logo_url: 'https://attacker.example/logo.png',
        });

        const response = await GET(new Request('https://www.partner.example/tenant-icon'));

        expect(response.status).toBe(200);
        expect(readPartnerLogo).not.toHaveBeenCalled();
    });

    it('falls back to the platform icon if an active logo file is unreadable by the image decoder', async () => {
        readPartnerLogo.mockResolvedValue(Buffer.from('not an image'));

        const response = await GET(new Request('https://www.partner.example/tenant-icon'));

        expect(response.status).toBe(200);
        const rendered = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
        expect(rendered.width).toBe(64);
        expect(rendered.height).toBe(64);
    });

    it('keeps the icon endpoint available if the tenant logo store temporarily fails', async () => {
        readPartnerLogo.mockRejectedValueOnce(new Error('temporary storage failure'));

        const response = await GET(new Request('https://www.partner.example/tenant-icon'));

        expect(response.status).toBe(200);
        const rendered = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
        expect(rendered.width).toBe(64);
        expect(rendered.height).toBe(64);
    });
});
