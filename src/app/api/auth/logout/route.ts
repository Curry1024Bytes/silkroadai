import { type NextRequest, NextResponse } from 'next/server';
import { clearSessionCookie, getSessionCookie } from '@/lib/auth/session';
import { getToonflowConfig } from '@/lib/toonflow/access';
import { revokeStudioGrant } from '@/lib/toonflow/grants';

// Cookie work + matches the rest of /api/auth — pin runtime.
export const runtime = 'nodejs';

/**
 * POST /api/auth/logout
 *
 * Single-device logout: clears the Portal session cookie on the responding
 * client. Does NOT bump `User.session_token_version` — that's a destructive
 * "kick all sessions everywhere" action reserved for password reset
 * (CLAUDE.md gotcha #16). If a future feature needs explicit "log out from
 * everywhere", build a separate /api/auth/logout-everywhere endpoint that
 * does increment the version.
 *
 * Revoke this browser's Web Studio grant before clearing the Portal session.
 * Already logged-out browsers still receive a cleared cookie.
 * In host-only mode the gateway also enforces the Portal origin for requests
 * from sibling subdomains.
 */
export async function POST(req?: NextRequest) {
    const cookie = req && getSessionCookie(req);
    if (cookie && getToonflowConfig()) await revokeStudioGrant(cookie);
    const res = NextResponse.json({ ok: true });
    clearSessionCookie(res, req);
    return res;
}
