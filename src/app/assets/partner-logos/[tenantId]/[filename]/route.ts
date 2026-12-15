import { readPartnerLogo } from '@/lib/partner/logo-storage';

export const runtime = 'nodejs';

export async function GET(_request: Request, { params }: { params: Promise<{ tenantId: string; filename: string }> }) {
    const { tenantId, filename } = await params;
    const bytes = await readPartnerLogo(tenantId, filename);
    if (!bytes) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    return new Response(bytes, {
        headers: {
            'Content-Type': 'image/webp',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'public, max-age=3600',
        },
    });
}
