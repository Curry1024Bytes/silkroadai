import { randomBytes } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import { getCurrentUser, getSessionCookie } from '@/lib/auth/session';
import { getToonflowConfig, studioPortalOrigin, studioTenantId, workspaceHost } from '@/lib/toonflow/access';
import { issueLaunchTicket, issueShellTicket } from '@/lib/toonflow/grants';
import { resolveTenantByHost } from '@/lib/tenant/resolve';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
    const config = getToonflowConfig();
    const headers = { 'Cache-Control': 'no-store' };
    if (!config) return new NextResponse(null, { status: 404, headers });
    const host = request.headers.get('host');
    const origin = request.headers.get('origin');
    if (
        !host ||
        !origin ||
        !URL.canParse(origin) ||
        new URL(origin).origin !== origin ||
        new URL(origin).host !== host
    ) {
        return new NextResponse(null, { status: 403, headers });
    }
    if (new URL(origin).protocol !== 'https:') return new NextResponse(null, { status: 403, headers });

    const tenant = await resolveTenantByHost(host, true);
    if (
        tenant.id === PLATFORM_TENANT_ID
            ? host !== config.portalHost || origin !== config.portalOrigin
            : tenant.primary_domain !== host || !tenant.domains.includes(host)
    ) {
        return new NextResponse(null, { status: 404, headers });
    }

    const cookie = getSessionCookie(request);
    const user = cookie && (await getCurrentUser(request));
    if (!user) {
        return NextResponse.redirect(new URL('/login?next=%2Fstudio', origin), { status: 303, headers });
    }
    if (
        studioPortalOrigin(user, tenant, config) !== origin ||
        (!config.selfService && config.accountTenants.get(user.id) !== studioTenantId(user))
    ) {
        return NextResponse.redirect(new URL('/studio', origin), { status: 303, headers });
    }
    const ticket = await (config.selfService ? issueShellTicket : issueLaunchTicket)(
        user.id,
        user.session_token_version,
        cookie,
        origin,
    );
    if (!ticket) return new NextResponse(null, { status: 403, headers });

    const studioOrigin = 'https://' + (config.selfService ? config.baseDomain : workspaceHost(user.id, config));
    const nonce = randomBytes(18).toString('base64');
    // The destination, ticket, and nonce are server-generated and limited to
    // URL-safe hosts and token characters. The ticket stays out of URLs.
    return new NextResponse(
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>创作台</title>' +
            '<form hidden method="post" action="' +
            studioOrigin +
            '/_llmroute/bootstrap">' +
            '<input type="hidden" name="ticket" value="' +
            ticket +
            '">' +
            '</form><noscript>请启用 JavaScript 后重新打开创作台。</noscript>' +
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
