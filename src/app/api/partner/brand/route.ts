import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { LOGO_MAX_BYTES, LOGO_PATH, logoFileError } from '@/lib/partner/logo-policy';
import { encodePartnerLogo, storePartnerLogo } from '@/lib/partner/logo-storage';

export const runtime = 'nodejs';

const colorRe = /^#[0-9a-fA-F]{6}$/;

const patchSchema = z.object({
    brand_name: z.string().trim().min(1).max(100).optional(),
    logo_url: z
        .string()
        .url()
        .max(500)
        .refine((value) => value.startsWith('https://'), 'Logo 地址需使用 HTTPS')
        .refine((value) => {
            try {
                // Only the server may assign a managed file. Never re-attach a retired file by URL.
                return !decodeURIComponent(new URL(value).pathname).startsWith(LOGO_PATH);
            } catch {
                return false;
            }
        }, '请直接上传 Logo')
        .nullable()
        .optional(),
    primary_color: z.string().regex(colorRe, '需 #RRGGBB 十六进制色值').nullable().optional(),
    support_email: z.string().trim().email().max(254).nullable().optional(),
    support_wechat: z.string().trim().max(64).nullable().optional(),
});

const brandSelect = {
    brand_name: true,
    logo_url: true,
    primary_color: true,
    support_email: true,
    support_wechat: true,
} as const;

// Bound the multipart envelope before parsing it, including requests without Content-Length.
async function readUpload(request: NextRequest, contentType: string) {
    const limit = LOGO_MAX_BYTES + 16 * 1024;
    if (Number(request.headers.get('content-length')) > limit) return null;
    const reader = request.body?.getReader();
    if (!reader) throw new Error('Missing upload');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > limit) {
                await reader.cancel().catch(() => {});
                return null;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    const form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': contentType } }).formData();
    const logo = form.get('logo');
    const fields = form.get('brand');
    if (!(logo instanceof File) || typeof fields !== 'string' || [...form.keys()].length !== 2) {
        throw new Error('Invalid upload');
    }
    return { logo, body: JSON.parse(fields) as unknown };
}

/** GET /api/partner/brand — 读取品牌配置 */
export async function GET(request: NextRequest) {
    const admin = await resolveAdmin(request, 'staff');
    if (!admin) return unauthorizedResponse(request);
    if (!admin.tenant_id || admin.tenant_id === PLATFORM_TENANT_ID) {
        return NextResponse.json({ error: '仅白标代理可访问' }, { status: 403 });
    }

    const tenant = await prisma.tenant.findUnique({
        where: { id: admin.tenant_id },
        select: brandSelect,
    });
    if (!tenant) return NextResponse.json({ error: '租户不存在' }, { status: 404 });

    return NextResponse.json({ brand: tenant });
}

/** PATCH /api/partner/brand — 更新品牌配置（代理可自改）*/
export async function PATCH(request: NextRequest) {
    const admin = await resolveAdmin(request, 'staff');
    if (!admin) return unauthorizedResponse(request);
    if (!admin.tenant_id || admin.tenant_id === PLATFORM_TENANT_ID) {
        return NextResponse.json({ error: '仅白标代理可访问' }, { status: 403 });
    }

    let body: unknown;
    let logo: File | undefined;
    const contentType = request.headers.get('content-type') || '';
    try {
        if (contentType.split(';')[0].trim().toLowerCase() === 'multipart/form-data') {
            const upload = await readUpload(request, contentType);
            if (!upload) return NextResponse.json({ error: 'logo_too_large' }, { status: 413 });
            ({ body, logo } = upload);
        } else {
            body = await request.json();
        }
    } catch {
        return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
    }
    const parsed = patchSchema.safeParse(body);
    if (!parsed.success) {
        return NextResponse.json(
            { error: 'invalid_input', issues: parsed.error.flatten().fieldErrors },
            { status: 400 },
        );
    }

    if (logo) {
        if (parsed.data.logo_url !== undefined) return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
        const error = logoFileError(logo);
        if (error) return NextResponse.json({ error }, { status: error === 'logo_too_large' ? 413 : 400 });
        const bytes = await encodePartnerLogo(logo);
        if (!bytes) return NextResponse.json({ error: 'invalid_logo' }, { status: 400 });
        try {
            parsed.data.logo_url = await storePartnerLogo(admin.tenant_id, bytes);
        } catch {
            return NextResponse.json({ error: 'logo_storage_unavailable' }, { status: 503 });
        }
    }
    if (Object.keys(parsed.data).length === 0) {
        return NextResponse.json({ error: '无可更新字段' }, { status: 400 });
    }

    try {
        const tenant = await prisma.tenant.update({
            where: { id: admin.tenant_id },
            data: parsed.data,
            select: brandSelect,
        });
        return NextResponse.json({ brand: tenant });
    } catch {
        // A lost commit response must not trigger deletion of a possibly active file.
        return NextResponse.json({ error: 'brand_save_failed' }, { status: 503 });
    }
}
