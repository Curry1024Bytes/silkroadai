'use server';

import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { NextRequest } from 'next/server';
import { cookieSecureForRequest } from '@/lib/auth/session';
import { getDemoPage, liveCookie } from '@/lib/partner/demo-page';

export async function switchPartnerView(view: 'live' | 'demo', seed: number) {
    const demo = await getDemoPage();
    if (demo?.info.session && demo.info.session.seed === seed) {
        const request = new NextRequest('http://internal/partner/demo', { headers: await headers() });
        (await cookies()).set(liveCookie, demo.key, {
            path: '/partner',
            httpOnly: true,
            sameSite: 'lax',
            secure: cookieSecureForRequest(request),
            maxAge: view === 'live' ? Math.ceil((demo.info.session.expiresAt - demo.info.now) / 1000) : 0,
        });
    }
    redirect(view === 'live' ? '/partner/dashboard' : '/partner/demo');
}
