import Link from 'next/link';
import { Activity } from 'lucide-react';
import { getLocale } from '@/lib/i18n/server';
import { pickMessages } from '@/lib/i18n';
import { modelsMessages } from '@/lib/i18n/messages/models';
import { commonMessages } from '@/lib/i18n/messages/common';
import { BackButton } from '@/components/BackButton';
import { Logo } from '@/components/brand/Logo';
import { FormError } from '@/components/ui/FormError';
import { loadPlazaData } from '@/lib/models/plaza-data';
import { loadPartnerPriceDisplay, resolveDisplayTenant } from '@/lib/partner/display-pricing';
import { getCurrentUser } from '@/lib/auth/session';
import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { PlazaLoader } from './plaza-loader';
import { loadPlazaRuntime } from './runtime';
import { qualityMessages } from './quality/messages';

async function pricingViewer() {
    const h = await headers();
    const cookie = h.get('cookie');
    const user = cookie
        ? await getCurrentUser(new NextRequest('http://internal/models', { headers: { cookie } }))
        : null;
    // 代理站点按代理零售率显示价格；平台站保持原样。
    const partner = await loadPartnerPriceDisplay(await resolveDisplayTenant(user?.tenant_id ?? null, h.get('host')));
    return { user, partner };
}

export async function ModelsCatalog({ embedded = false }: { embedded?: boolean }) {
    const locale = await getLocale();
    const m = pickMessages(modelsMessages, locale);
    const c = pickMessages(commonMessages, locale);
    const quality = (
        <Link
            href={embedded ? '/workspace/models/quality' : '/models/quality'}
            className="inline-flex min-h-11 w-fit items-center gap-2 rounded-lg border border-brand-border bg-surface px-3 text-sm font-semibold text-navy hover:bg-paper-muted focus-visible:outline-2 focus-visible:outline-brand-accent"
        >
            <Activity size={16} aria-hidden="true" />
            {pickMessages(qualityMessages, locale).nav}
        </Link>
    );
    let catalog: Awaited<ReturnType<typeof loadPlazaData>> | null = null;
    try {
        const viewer = await pricingViewer();
        catalog = await loadPlazaData(viewer.user, viewer.partner);
    } catch (err) {
        console.warn('[models] loadPlazaData failed:', err);
    }

    const content = !catalog ? (
        <>
            <h1 className="m-0 mb-4 text-3xl font-semibold text-navy">{m.catalog.heading}</h1>
            <FormError severity="banner">{m.catalog.loadFailed}</FormError>
        </>
    ) : (
        <PlazaLoader
            key={`${catalog.portal_viewer_key}:${catalog.portal_snapshot}`}
            runtime={await loadPlazaRuntime()}
            initialData={catalog}
            embedded={embedded}
        />
    );

    if (embedded) {
        return (
            <section className="space-y-4">
                <div className="flex justify-end">{quality}</div>
                {content}
            </section>
        );
    }

    return (
        <main className="min-h-screen bg-paper px-4 py-8">
            <div className="mx-auto max-w-[1800px]">
                <header className="mb-6 flex flex-col gap-3">
                    <BackButton className="inline-flex w-fit cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-xs text-muted-ink no-underline transition-colors duration-150 ease-brand hover:text-brand-accent">
                        <span aria-hidden="true">←</span>
                        <span>{c.nav.back}</span>
                    </BackButton>
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-center gap-3">
                            <Logo variant="primary-flat" size={28} />
                            <p className="m-0 text-xs text-minor-ink">One route. Every model.</p>
                        </div>
                        {quality}
                    </div>
                </header>
                {content}
            </div>
        </main>
    );
}
