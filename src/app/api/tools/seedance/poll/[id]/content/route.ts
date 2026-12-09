import { NextRequest, NextResponse } from 'next/server';

import { PORTAL_SELF_V1_BASE } from '@/lib/seedance/tools-proxy-base';

// OpenAI-video plugin queries return task status, and the result is retrieved
// separately with the same customer's key. Never put the key into a video URL.
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
    const auth = req.headers.get('authorization');
    if (!auth) return NextResponse.json({ error: '缺少 API Key' }, { status: 401 });
    const { id } = await ctx.params;
    try {
        const up = await fetch(`${PORTAL_SELF_V1_BASE}/v1/videos/${encodeURIComponent(id)}/content`, {
            headers: { Authorization: auth },
            cache: 'no-store',
        });
        return new NextResponse(up.body, {
            status: up.status,
            headers: {
                'Content-Type': up.headers.get('content-type') || 'application/octet-stream',
                'Cache-Control': 'private, no-store',
                'X-Content-Type-Options': 'nosniff',
            },
        });
    } catch {
        return NextResponse.json({ error: { message: '视频文件暂不可用' } }, { status: 502 });
    }
}
