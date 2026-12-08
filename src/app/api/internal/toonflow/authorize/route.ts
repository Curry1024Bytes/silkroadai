import { type NextRequest, NextResponse } from 'next/server';
import { getToonflowConfig, identifyWorkspace, STUDIO_COOKIE } from '@/lib/toonflow/access';
import { authorizeStudioSession } from '@/lib/toonflow/grants';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
    const headers = { 'Cache-Control': 'no-store' };
    const config = getToonflowConfig();
    const userId = config && identifyWorkspace(request.headers, config);
    if (!userId) return new NextResponse(null, { status: 403, headers });
    const session = request.cookies.get(STUDIO_COOKIE)?.value;
    const authorized = session && (await authorizeStudioSession(userId, session));
    return new NextResponse(null, { status: authorized ? 204 : 401, headers });
}
