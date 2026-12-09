import { type NextRequest, NextResponse } from 'next/server';
import { getToonflowConfig, STUDIO_COOKIE } from '@/lib/toonflow/access';
import { exchangeLaunchTicket, exchangeSelfServiceTicket } from '@/lib/toonflow/grants';
import { resolveGatewayWorkspace } from '@/lib/toonflow/workspace-access';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
    const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
    const config = getToonflowConfig();
    const binding = await resolveGatewayWorkspace(request.headers);
    const userId = binding?.userId;
    if (!config || !userId) return new NextResponse(null, { status: 404, headers });
    if (request.headers.get('content-type') !== 'application/x-www-form-urlencoded') {
        return new NextResponse(null, { status: 415, headers });
    }
    // The gateway limits the bootstrap body to 1 KiB. A normal form sends
    // exactly this encoding for the URL-safe ticket.
    const body = await request.text();
    const ticket = /^ticket=([A-Za-z0-9_-]{43})$/.exec(body)?.[1];
    if (!ticket) return new NextResponse(null, { status: 400, headers });

    const studio = config.selfService
        ? await exchangeSelfServiceTicket(
              'workspace',
              ticket,
              request.headers.get('origin'),
              userId,
              binding?.workspace?.tenant_id,
          )
        : await exchangeLaunchTicket(userId, ticket, request.headers.get('origin'));
    if (!studio) return new NextResponse(null, { status: 403, headers });
    const response = new NextResponse(null, { status: 303, headers: { ...headers, Location: '/' } });
    response.cookies.set(STUDIO_COOKIE, studio.session, {
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        expires: studio.expiresAt,
    });
    return response;
}
