import 'server-only';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { BRAND_SITE_URL } from '@/lib/public-config';
import { getCurrentTenant } from '@/lib/tenant/resolve';
import { readPartnerLogo } from '@/lib/partner/logo-storage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const LOGO_REFERENCE = /^\/assets\/partner-logos\/([0-9a-f-]{36})\/([0-9a-f-]{36})\.webp$/i;

function activeUploadedLogo(tenant: Awaited<ReturnType<typeof getCurrentTenant>>) {
    if (!tenant.logo_url) return null;
    try {
        const logo = new URL(tenant.logo_url);
        if (logo.origin !== new URL(BRAND_SITE_URL).origin) return null;
        const match = decodeURIComponent(logo.pathname).match(LOGO_REFERENCE);
        if (!match || match[1] !== tenant.id) return null;
        return match[2] + '.webp';
    } catch {
        return null;
    }
}

async function platformIcon(size: 64 | 180) {
    const publicDir = join(process.cwd(), 'public');
    if (size === 180) return readFile(join(publicDir, 'platform-apple-icon.png'));
    const svg = await readFile(join(publicDir, 'platform-brand-icon.svg'));
    return sharp(svg, { limitInputPixels: 4096 * 4096 })
        .resize(size, size, { fit: 'contain' })
        .png()
        .toBuffer();
}

export async function GET(request: Request) {
    const size = new URL(request.url).searchParams.get('size') === '180' ? 180 : 64;
    const tenant = await getCurrentTenant();
    const filename = activeUploadedLogo(tenant);
    let logo: Buffer | null = null;
    if (filename) {
        try {
            logo = await readPartnerLogo(tenant.id, filename);
        } catch {
            // The favicon is non-critical; filesystem/database trouble should
            // not prevent serving the platform fallback asset.
        }
    }
    let image: Buffer | null = null;
    if (logo) {
        try {
            image = await sharp(logo, { limitInputPixels: 16_777_216, failOn: 'warning' })
                .rotate()
                .resize(size, size, {
                    fit: 'contain',
                    background: { r: 0, g: 0, b: 0, alpha: 0 },
                })
                .png()
                .toBuffer();
        } catch {
            // A damaged or unexpectedly undecodable file should not break the
            // page head; use the safe built-in platform icon instead.
        }
    }

    // Copy Node's Buffer into a web-standard Uint8Array backed by a plain
    // ArrayBuffer for the Fetch Response body type.
    const body = Uint8Array.from(image || (await platformIcon(size)));
    return new Response(body, {
        headers: {
            'Content-Type': 'image/png',
            'X-Content-Type-Options': 'nosniff',
            // This URL varies by Host; never let a shared proxy serve one tenant's icon to another.
            'Cache-Control': 'private, no-store, max-age=0',
            Vary: 'Host',
        },
    });
}
