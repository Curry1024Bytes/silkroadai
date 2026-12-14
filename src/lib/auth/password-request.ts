import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { validNewPassword } from './password-policy';

export const passwordFields = {
    newPassword: z.string().max(72).refine(validNewPassword),
    confirmPassword: z.string().max(72),
};

export function passwordsMatch(value: { newPassword: string; confirmPassword: string }) {
    return value.newPassword === value.confirmPassword;
}

// Host is supplied by the reverse proxy. The Next.js URL may contain the container address.
export function isSameOriginPasswordRequest(req: NextRequest) {
    const host = req.headers.get('host')?.toLowerCase();
    const origin = req.headers.get('origin');
    const site = req.headers.get('sec-fetch-site');
    if (!host || !origin || (site && site !== 'same-origin')) return false;
    if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return false;
    return origin === `https://${host}` || (process.env.NODE_ENV !== 'production' && origin === `http://${host}`);
}
