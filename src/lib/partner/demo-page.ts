import 'server-only';
import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { demoOwner, readDemo } from './demo';
import type { DemoTab } from './demo-types';

export async function getDemoPage() {
    const owner = await demoOwner(new NextRequest('http://internal/partner/demo', { headers: await headers() }));
    if (!owner) return null;
    const info = await readDemo(owner.tenantId, owner.userId);
    return info?.session ? info : null;
}

export async function redirectIfDemo(tab: DemoTab) {
    if (await getDemoPage()) redirect('/partner/demo?tab=' + tab);
}
