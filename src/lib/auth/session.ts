import { cache } from 'react';
import type { NextRequest, NextResponse } from 'next/server';
import type { User } from '@prisma/client';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { prisma } from '@/lib/db';
import { resolveTenantByHost } from '@/lib/tenant/resolve';
import { signSession as signSessionRaw, verifySession } from './jwt';
import { authCookieName, hostOnlyCookiesEnabled } from './cookie-policy';

export const SESSION_COOKIE_NAME = 'silkroad_session';
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

export function getSessionCookie(req: NextRequest): string | undefined {
    return req.cookies.get(authCookieName(SESSION_COOKIE_NAME))?.value;
}

/**
 * Legacy Domain attribute for session and OAuth-state cookies. In host-only
 * mode the old Domain is retained here so the setters can expire the old
 * cookies while issuing new __Host- cookies without a Domain attribute.
 *
 * Why: the portal historically served OAuth start and callback routes on
 * different hosts. A host-scoped state cookie was invisible to the callback,
 * producing state_mismatch. Keeping this configurable also supports the
 * LLmRoute apex/API split without hard-coding a cookie domain in code.
 *
 * Keep `BRAND_COOKIE_DOMAIN=.llmroute.club` while migrating the production
 * apex to host-only mode. Leave empty/unset in local dev — browsers refuse
 * Domain attributes on localhost.
 */
export function brandCookieDomain(): string | undefined {
    const v = process.env.BRAND_COOKIE_DOMAIN;
    return v && v.length > 0 ? v : undefined;
}

export function sessionCookieDomain(req?: NextRequest): string | undefined {
    const domain = brandCookieDomain();
    const hostHeader = req?.headers.get('host');
    if (!domain || !hostHeader) return domain;

    const host = hostHeader.split(':')[0].toLowerCase().replace(/\.$/, '');
    const base = domain.trim().toLowerCase().replace(/^\./, '');
    return host === base || host.endsWith(`.${base}`) ? domain : undefined;
}

export class UnauthorizedError extends Error {
    constructor(message = 'Unauthorized') {
        super(message);
        this.name = 'UnauthorizedError';
    }
}

/**
 * Inner verify+lookup, keyed by raw cookie value. Wrapped in React.cache()
 * so multiple `getCurrentUser` calls within the same request (e.g. layout +
 * nested page server components) collapse to a single jose verify + DB read.
 *
 * cache() dedups by argument identity. We pass a string (the cookie value)
 * so all callers sharing the same session in one request hit the same memo
 * slot. Each new request gets its own cache (per-render, per the React 19
 * server-component model).
 */
const _resolveUserFromCookie = cache(async (cookieValue: string | undefined): Promise<User | null> => {
    if (!cookieValue) return null;

    const payload = await verifySession(cookieValue);
    if (!payload) return null;

    const user = await prisma.user.findUnique({ where: { id: payload.userId } });
    if (!user) return null;
    if (user.session_token_version !== payload.tokenVersion) return null;

    return user;
});

/**
 * Resolve the request's logged-in user.
 *
 * Returns null on:
 *   - no cookie
 *   - JWT signature/issuer/expiry invalid
 *   - JWT payload missing sub / tv
 *   - user no longer exists
 *   - JWT tv doesn't match user.session_token_version (i.e. the user reset
 *     their password / logged out everywhere since this token was issued)
 *
 * W4-2 D7: dedupes within a request via React.cache() — layout + nested
 * page can both call this and we'll only hit the DB once. The cookie-value
 * cache key works because:
 *   1. Layout + page in the same request see identical cookies, so both
 *      lookups hash to the same memo slot (1 DB read).
 *   2. Different users / revoked sessions get different cookie values, so
 *      no cross-talk between requests.
 */
export async function getCurrentUser(req: NextRequest): Promise<User | null> {
    const token = getSessionCookie(req);
    const user = await _resolveUserFromCookie(token);
    const host = req.headers.get('host');
    if (user && host) {
        const tenant = await resolveTenantByHost(host);
        if (tenant.id !== PLATFORM_TENANT_ID && (user.tenant_id !== tenant.id || tenant.status !== 'active')) {
            return null;
        }
    }
    return user;
}

export async function requireUser(req: NextRequest): Promise<User> {
    const user = await getCurrentUser(req);
    if (!user) throw new UnauthorizedError();
    return user;
}

/**
 * Sign a session JWT for the given user. Performs one DB read to capture the
 * current session_token_version so the JWT can be invalidated later by
 * bumping that column (see W3 D4 forgot-password flow).
 *
 * Throws if the user doesn't exist (callers should never sign a session for
 * a phantom user; if you need a no-op, branch before calling).
 */
export async function signSession(userId: string, oauth?: 'google' | 'github'): Promise<string> {
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { session_token_version: true },
    });
    if (!user) throw new Error(`signSession: user ${userId} not found`);
    return signSessionRaw(userId, user.session_token_version, oauth);
}

/**
 * Secure 属性:生产默认 true;`SESSION_COOKIE_SECURE=false` 显式关(独立门户裸 IP
 * HTTP 入口用 —— Secure cookie 在纯 HTTP 会被浏览器直接丢弃,登录永远回登录页。
 * 主站实例不设此 env,行为不变)。同实例还需 `BRAND_COOKIE_DOMAIN=` 置空:
 * `.llmroute.club` 的 Domain 属性对 IP host 无效,浏览器整个拒收 cookie。
 */
function cookieSecure(): boolean {
    if (process.env.SESSION_COOKIE_SECURE === 'false') return false;
    return process.env.NODE_ENV === 'production';
}

/**
 * 本请求是否应发 Secure cookie。真实 HTTPS 入口(`X-Forwarded-Proto: https`,由 Caddy 注入)
 * → **强制 true**,不受 `SESSION_COOKIE_SECURE=false` env 影响;否则回落 env 判定。
 *
 * 目的:同一批企业实例同时服务【裸 IP-HTTP 入口】(env 设 false 才能登录)和【域名-HTTPS 入口】
 * (独立 HTTPS 域名,应发 Secure cookie)。按请求协议决定 → 域名客户拿到 Secure cookie(安全到位)、
 * 裸 IP 客户照常登录。实例只绑 127.0.0.1、Caddy 为唯一入口 → 该头可信,客户端无法伪造。
 * 主站恒 HTTPS(xfp=https)→ 恒 true,行为与改动前一致。
 */
export function cookieSecureForRequest(req: NextRequest): boolean {
    const xfp = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    return xfp === 'https' ? true : cookieSecure();
}

export function setSessionCookie(res: NextResponse, token: string, req?: NextRequest): void {
    const hostOnly = hostOnlyCookiesEnabled();
    res.cookies.set({
        name: authCookieName(SESSION_COOKIE_NAME),
        value: token,
        httpOnly: true,
        secure: hostOnly || (req ? cookieSecureForRequest(req) : cookieSecure()),
        sameSite: 'lax',
        path: '/',
        maxAge: SESSION_MAX_AGE_SECONDS,
        domain: hostOnly ? undefined : sessionCookieDomain(req),
    });
    if (hostOnly) clearLegacySessionCookie(res, req);
}

export function clearSessionCookie(res: NextResponse, req?: NextRequest): void {
    // Domain MUST match what setSessionCookie wrote — otherwise the browser
    // treats the clear as setting a different cookie and the original is
    // left untouched.
    const hostOnly = hostOnlyCookiesEnabled();
    res.cookies.set({
        name: authCookieName(SESSION_COOKIE_NAME),
        value: '',
        httpOnly: true,
        secure: hostOnly || (req ? cookieSecureForRequest(req) : cookieSecure()),
        sameSite: 'lax',
        path: '/',
        maxAge: 0,
        domain: hostOnly ? undefined : sessionCookieDomain(req),
    });
    if (hostOnly) clearLegacySessionCookie(res, req);
}

function clearLegacySessionCookie(res: NextResponse, req?: NextRequest): void {
    res.cookies.set({
        name: SESSION_COOKIE_NAME,
        value: '',
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: '/',
        maxAge: 0,
        domain: sessionCookieDomain(req),
    });
}
