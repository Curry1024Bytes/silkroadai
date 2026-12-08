import { randomBytes } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import { getCurrentUser, getSessionCookie } from '@/lib/auth/session';
import { getToonflowConfig, isStudioAccount, workspaceHost } from '@/lib/toonflow/access';
import { issueLaunchTicket } from '@/lib/toonflow/grants';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
    const config = getToonflowConfig();
    const headers = { 'Cache-Control': 'no-store' };
    if (!config || request.headers.get('host') !== config.portalHost) {
        return new NextResponse(null, { status: 404, headers });
    }
    if (request.headers.get('origin') !== config.portalOrigin) {
        return new NextResponse(null, { status: 403, headers });
    }

    const cookie = getSessionCookie(request);
    const user = cookie && (await getCurrentUser(request));
    if (!user) {
        return NextResponse.redirect(new URL('/login?next=%2Fstudio', config.portalOrigin), { status: 303, headers });
    }
    if (!isStudioAccount(user) || !config.allowedAccounts.has(user.id)) {
        return NextResponse.redirect(new URL('/studio', config.portalOrigin), { status: 303, headers });
    }
    const ticket = await issueLaunchTicket(user.id, user.session_token_version, cookie);
    if (!ticket) return new NextResponse(null, { status: 403, headers });

    const studioOrigin = 'https://' + workspaceHost(user.id, config);
    const nonce = randomBytes(18).toString('base64');
    // The destination, ticket, and nonce are server-generated and limited to
    // URL-safe hosts and token characters. The ticket stays out of URLs.
    return new NextResponse(
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>打开创作工作台</title>' +
            '<form method="post" action="' +
            studioOrigin +
            '/_llmroute/bootstrap">' +
            '<input type="hidden" name="ticket" value="' +
            ticket +
            '">' +
            '<button type="submit">继续打开创作工作台</button></form>' +
            '<script nonce="' +
            nonce +
            '">document.forms[0].submit()</script></html>',
        {
            headers: {
                ...headers,
                'Content-Type': 'text/html; charset=utf-8',
                'Content-Security-Policy':
                    "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; script-src 'nonce-" +
                    nonce +
                    "'; form-action " +
                    studioOrigin,
                'Referrer-Policy': 'strict-origin-when-cross-origin',
            },
        },
    );
}
