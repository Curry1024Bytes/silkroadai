import 'server-only';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { prisma } from '@/lib/db';
import { BRAND_SITE_URL } from '@/lib/public-config';
import { LOGO_PATH, logoFileError } from './logo-policy';

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GRACE_MS = 24 * 60 * 60 * 1000;

function logoRoot() {
    if (process.env.PARTNER_LOGO_DIR) return process.env.PARTNER_LOGO_DIR;
    if (process.env.NODE_ENV === 'production') throw new Error('Missing partner logo volume');
    return join(process.cwd(), 'deploy/runtime/partner-logos');
}

function isLogoFile(name: string) {
    return name.endsWith('.webp') && ID.test(name.slice(0, -5));
}

function logoPath(url: string | null) {
    if (!url) return null;
    try {
        return decodeURIComponent(new URL(url).pathname);
    } catch {
        return null;
    }
}

function imageType(bytes: Buffer) {
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
    if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
    return null;
}

// Never carry the original filename, metadata or untrusted image bytes into the public file.
export async function encodePartnerLogo(file: File) {
    if (logoFileError(file)) return null;
    const bytes = Buffer.from(await file.arrayBuffer());
    const signature = imageType(bytes);
    if (signature !== file.type) return null;
    try {
        const image = sharp(bytes, { limitInputPixels: 16_777_216, failOn: 'warning' });
        const metadata = await image.metadata();
        if (`image/${metadata.format}` !== signature || (metadata.pages ?? 1) > 1) return null;
        return await image
            .rotate()
            .trim({ threshold: 20 })
            .resize(1024, 512, { fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 88 })
            .toBuffer();
    } catch {
        return null;
    }
}

export async function storePartnerLogo(tenantId: string, data: Buffer) {
    if (!ID.test(tenantId)) throw new Error('Invalid logo owner');
    const root = logoRoot();
    if (process.env.NODE_ENV !== 'production') await mkdir(root, { recursive: true });
    const dir = join(root, tenantId);
    await mkdir(dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err;
    });
    const filename = `${randomUUID()}.webp`;
    await writeFile(join(dir, filename), data, { flag: 'wx', mode: 0o600 });
    return `${BRAND_SITE_URL}${LOGO_PATH}${tenantId}/${filename}`;
}

export async function readPartnerLogo(tenantId: string, filename: string) {
    if (!ID.test(tenantId) || !isLogoFile(filename)) return null;
    const owner = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { logo_url: true } });
    if (!owner || logoPath(owner.logo_url) !== `${LOGO_PATH}${tenantId}/${filename}`) return null;
    return readFile(join(logoRoot(), tenantId, filename)).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null;
        throw err;
    });
}

// Reconcile from committed references instead of unlinking on PATCH. This covers concurrent saves,
// ambiguous database errors, admin edits and interrupted uploads. Active logos have no expiry.
export async function sweepUnusedPartnerLogos(now = Date.now()) {
    if (process.env.NODE_ENV === 'production' && !process.env.PARTNER_LOGO_DIR) return;
    const root = logoRoot();
    const dirs = await readdir(root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return [];
        throw err;
    });
    if (!dirs.length) return;
    const tenants = await prisma.tenant.findMany({ where: { logo_url: { not: null } }, select: { logo_url: true } });
    const inUse = new Set(tenants.map(({ logo_url }) => logoPath(logo_url)));
    for (const dir of dirs) {
        if (!dir.isDirectory() || !ID.test(dir.name)) continue;
        const folder = join(root, dir.name);
        for (const entry of await readdir(folder, { withFileTypes: true })) {
            if (!entry.isFile() || !isLogoFile(entry.name) || inUse.has(`${LOGO_PATH}${dir.name}/${entry.name}`))
                continue;
            const path = join(folder, entry.name);
            if ((await stat(path)).mtimeMs < now - GRACE_MS) await unlink(path);
        }
    }
}
