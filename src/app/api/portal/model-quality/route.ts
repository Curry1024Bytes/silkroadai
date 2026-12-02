import { NextRequest, NextResponse } from 'next/server';
import { listPublicQuality } from '@/lib/model-quality/public';
import { readQualityBoardVisibility } from '@/lib/model-quality/settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
    const headers = { 'Cache-Control': 'private, no-store' };
    try {
        if (!(await readQualityBoardVisibility())) {
            return NextResponse.json({ error: 'not_found' }, { status: 404, headers });
        }
        const now = new Date();
        return NextResponse.json(
            { asOf: now.toISOString(), items: await listPublicQuality(request, now) },
            { headers },
        );
    } catch {
        return NextResponse.json({ error: 'quality_unavailable' }, { status: 503, headers });
    }
}
