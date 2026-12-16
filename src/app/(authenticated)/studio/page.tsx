import { tenantPageTitle } from '@/lib/tenant/metadata';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { NextRequest } from 'next/server';
import { ArrowUpRight, Clapperboard } from 'lucide-react';
import { getCurrentUser } from '@/lib/auth/session';
import { pickMessages } from '@/lib/i18n';
import { commonMessages } from '@/lib/i18n/messages/common';
import { studioMessages } from '@/lib/i18n/messages/studio';
import { getLocale, getMessages } from '@/lib/i18n/server';
import { getCurrentTenant } from '@/lib/tenant/resolve';
import { getToonflowConfig, getToonflowEntry, studioPortalOrigin, studioTenantId } from '@/lib/toonflow/access';

export async function generateMetadata(): Promise<Metadata> {
    const { nav } = await getMessages(commonMessages);
    return { title: await tenantPageTitle(nav.studio) };
}

export default async function StudioPage() {
    const h = await headers();
    const user = await getCurrentUser(
        new NextRequest('http://internal/studio', {
            headers: { cookie: h.get('cookie') ?? '', host: h.get('host') ?? '' },
        }),
    );
    if (!user) redirect('/login?next=%2Fstudio');

    const [tenant, locale] = await Promise.all([getCurrentTenant(), getLocale()]);
    const studioConfig = getToonflowConfig();
    const studioOrigin = studioConfig && studioPortalOrigin(user, tenant, studioConfig);
    const canUsePortalEntry = !!studioOrigin && new URL(studioOrigin).host === h.get('host')?.toLowerCase();
    const entry = canUsePortalEntry
        ? getToonflowEntry(user.id, studioTenantId(user))
        : { state: 'unavailable' as const };
    const { nav } = pickMessages(commonMessages, locale);
    const m = pickMessages(studioMessages, locale);

    return (
        <section aria-labelledby="studio-title" className="max-w-3xl space-y-6">
            <h1 id="studio-title" className="m-0 text-[28px] font-semibold leading-tight text-portal-ink">
                {nav.studio}
            </h1>
            <section
                aria-labelledby="studio-workspace"
                className="rounded-lg border border-portal-line bg-portal-panel p-5 shadow-portal sm:p-6"
            >
                <div className="flex items-start gap-3">
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-portal-gold-soft text-portal-gold">
                        <Clapperboard size={20} strokeWidth={1.7} aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                        <h2 id="studio-workspace" className="m-0 text-base font-semibold text-portal-ink">
                            {m.workspace}
                        </h2>
                        <p className="m-0 mt-1 text-sm leading-relaxed text-portal-muted">{m.intro}</p>
                    </div>
                </div>
                {entry.state === 'ready' ? (
                    <form action={entry.href} method="post" target="_blank" rel="noopener" className="mt-5">
                        <button
                            type="submit"
                            className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-lg bg-brand-accent px-4 py-2 text-sm font-semibold text-white motion-safe:transition-colors hover:bg-brand-accent-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-accent"
                        >
                            {m.launch}
                            <ArrowUpRight size={16} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                            <span className="sr-only">{nav.opensInNewTab}</span>
                        </button>
                    </form>
                ) : (
                    <p className="m-0 mt-5 rounded-md bg-portal-soft px-3 py-2.5 text-sm text-portal-muted">
                        {m.unavailable}
                    </p>
                )}
            </section>
        </section>
    );
}
