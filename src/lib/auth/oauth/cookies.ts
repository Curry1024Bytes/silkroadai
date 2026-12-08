import type { NextRequest, NextResponse } from 'next/server';
import { authCookieName, hostOnlyCookiesEnabled } from '../cookie-policy';
import { brandCookieDomain } from '../session';

// Ten minutes covers the roundtrip through the provider's consent screen.
const COOKIE_MAX_AGE_SECONDS = 600;

function cookieOptions(maxAge: number, hostOnly: boolean) {
    return {
        httpOnly: true,
        secure: hostOnly || process.env.NODE_ENV === 'production',
        sameSite: 'lax' as const,
        path: '/',
        maxAge,
        domain: hostOnly ? undefined : brandCookieDomain(),
    };
}

export function getOAuthCookie(req: NextRequest, legacyName: string): string | undefined {
    return req.cookies.get(authCookieName(legacyName))?.value;
}

export function setOAuthCookie(res: NextResponse, legacyName: string, value: string): void {
    const hostOnly = hostOnlyCookiesEnabled();
    res.cookies.set(authCookieName(legacyName), value, cookieOptions(COOKIE_MAX_AGE_SECONDS, hostOnly));
    if (hostOnly) res.cookies.set(legacyName, '', cookieOptions(0, false));
}

export function clearOAuthCookie(res: NextResponse, legacyName: string): void {
    const hostOnly = hostOnlyCookiesEnabled();
    res.cookies.set(authCookieName(legacyName), '', cookieOptions(0, hostOnly));
    if (hostOnly) res.cookies.set(legacyName, '', cookieOptions(0, false));
}
