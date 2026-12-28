import type { NextRequest } from 'next/server';

/**
 * Extract the originating client IP from a NextRequest, preferring the
 * single-hop header explicitly set by the trusted Nginx edge. The forwarded
 * chain is only a fallback for local/dev and older proxy configurations.
 *
 * Order:
 *   1. X-Real-IP — production Nginx overwrites this from CF-Connecting-IP or
 *      remote_addr; do not prefer client-controllable X-Forwarded-For.
 *   2. X-Forwarded-For — first comma-separated hop for proxy fallback.
 *   3. null — bare/dev request without a proxy in front.
 *
 * Truncated at 45 chars (max IPv6 length is 39; +6 padding) to stay
 * inside the User.last_login_ip column expectations and resist
 * adversarial header bloat.
 *
 * Note: trust here assumes the host-level Nginx is the only thing setting
 * these headers. If we ever sit behind another proxy, the first hop in
 * X-Forwarded-For becomes spoofable; revisit at that point.
 */
const MAX_IP_LEN = 45;

export function extractClientIP(req: NextRequest): string | null {
    const xri = req.headers.get('x-real-ip');
    if (xri) {
        const v = xri.trim();
        if (v) return v.slice(0, MAX_IP_LEN);
    }

    const xff = req.headers.get('x-forwarded-for');
    if (xff) {
        const first = xff.split(',')[0]?.trim();
        if (first) return first.slice(0, MAX_IP_LEN);
    }
    return null;
}
