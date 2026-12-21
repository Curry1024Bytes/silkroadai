import 'server-only';
import { cache } from 'react';
import { redirect } from 'next/navigation';
import { cookies, headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { demoOwner, readDemo } from './demo';
import type { DemoTab } from './demo-types';

export const liveCookie = 'partner_live_view';

export const getDemoPage = cache(async () => {
    const owner = await demoOwner(new NextRequest('http://internal/partner/demo', { headers: await headers() }));
    if (!owner) return null;
    const info = await readDemo(owner.tenantId, owner.userId);
    if (!info?.session) return null;
    const key = `${owner.tenantId}.${info.session.seed}`;
    return { info, key, live: (await cookies()).get(liveCookie)?.value === key };
});

export async function redirectIfDemo(tab: DemoTab) {
    const demo = await getDemoPage();
    if (demo && !demo.live) redirect('/partner/demo?tab=' + tab);
}
