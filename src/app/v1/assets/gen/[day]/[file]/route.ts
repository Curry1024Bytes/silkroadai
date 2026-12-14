import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getPublicUrl } from '@/lib/r2/client';
import { normalizeHost } from '@/lib/tenant/resolve';
import { activeOrRetiring } from '@/lib/partner/api-domain';

// Same capability as the public CDN object: an opaque generated filename, never an arbitrary URL.
export async function GET(req: NextRequest, ctx: { params: Promise<{ day: string; file: string }> }) {
    const { day, file } = await ctx.params;
    const missing = () => new NextResponse(null, { status: 404 });
    if (
        !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(png|jpg|webp)$/.test(file)
    )
        return missing();
    const row = await prisma.partnerApiDomain.findFirst({
        where: { domain: normalizeHost(req.headers.get('host')), tenant: { status: 'active' } },
    });
    if (!row || !activeOrRetiring(row, Date.now())) return missing();
    try {
        const response = await fetch(getPublicUrl(`gen/${day}/${file}`), {
            method: req.method,
            redirect: 'error',
            signal: AbortSignal.timeout(60000),
        });
        const mime = response.headers.get('content-type')?.split(';')[0];
        if (!response.ok || !mime || !['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
            await response.body?.cancel();
            return missing();
        }
        return new NextResponse(response.body, {
            headers: { 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': '*' },
        });
    } catch {
        return new NextResponse(null, { status: 502 });
    }
}
export const HEAD = GET;
