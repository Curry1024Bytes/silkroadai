import { NextRequest, NextResponse } from 'next/server';
import { listPublicQuality } from '@/lib/model-quality/public';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
    const headers = { 'Cache-Control': 'private, no-store' };
    try {
        const now = new Date();
        return NextResponse.json(
            { asOf: now.toISOString(), items: await listPublicQuality(request, now) },
            { headers },
        );
    } catch {
        return NextResponse.json({ error: 'quality_unavailable' }, { status: 503, headers });
    }
}
