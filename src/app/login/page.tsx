/**
 * Minimal portal login UI. Server component verifies that the visitor isn't
 * already logged in (in which case we send them on to /dashboard or wherever
 * the next= param requested), then mounts the client form.
 *
 * W4-2 D7 amend: default landing flipped from /pay → /dashboard now that the
 * authenticated route group exists. /pay still works (legitimate `next=`
 * targets are honored as long as they pass safeNext) — only the *default*
 * fallback changed.
 *
 * W7 P2 visual rebrand: warm-paper backdrop + brand-accent left rail on the
 * card matches the landing page so the auth handoff is continuous. Form
 * primitives (Input / Label / Button / FormError) are imported from
 * `@/components/ui/`.
 */
import { Suspense } from 'react';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth/session';
import { BrandLogo } from '@/components/brand/BrandLogo';
import { Card } from '@/components/ui/Card';
import { FormError } from '@/components/ui/FormError';
import { LocaleSwitcher } from '@/components/LocaleSwitcher';
import { getLocale } from '@/lib/i18n/server';
import { pickMessages } from '@/lib/i18n';
import { authMessages } from '@/lib/i18n/messages/auth';
import { landingMessages } from '@/lib/i18n/messages/landing';
import { LoginForm } from './login-form';
import { getCurrentTenant } from '@/lib/tenant/resolve';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { isPublicPartnerActivationEnabled } from '@/lib/order/partner-activation-access';
import { getTurnstileSiteKey } from '@/lib/auth/turnstile';

export const dynamic = 'force-dynamic';
export async function generateMetadata() {
    const [locale, tenant] = await Promise.all([getLocale(), getCurrentTenant()]);
    return { title: pickMessages(authMessages, locale).login.pageTitle(tenant.brand_name) };
}

async function getSessionUser() {
    const h = await headers();
    const cookie = h.get('cookie') || '';
    const req = new NextRequest('http://internal/login', {
        method: 'GET',
        headers: { cookie },
    });
    return getCurrentUser(req);
}

/** Whitelist of safe internal `next` redirect targets — refuse anything that
 *  smells like an open redirect. Same rule we'd want to apply to OAuth's
 *  state cookie carrying a return path in a future patch (W6 scope). */
function safeNext(raw: string | undefined): string {
    if (!raw) return '/dashboard';
    if (!raw.startsWith('/')) return '/dashboard';
    if (raw.startsWith('//')) return '/dashboard'; // protocol-relative URL
    return raw;
}

export default async function LoginPage({
    searchParams,
}: {
    searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
    const params = (await searchParams) ?? {};
    const next = typeof params.next === 'string' ? safeNext(params.next) : '/dashboard';
    const oauthError = typeof params.oauth_error === 'string' ? params.oauth_error : null;

    const [user, tenant] = await Promise.all([getSessionUser(), getCurrentTenant()]);
    const isPlatform = tenant.id === PLATFORM_TENANT_ID;
    if (user && (isPlatform || (user.tenant_id === tenant.id && tenant.status === 'active'))) {
        redirect(next);
    }

    const locale = await getLocale();
    const m = pickMessages(authMessages, locale);

    // Friendly copy for known OAuth callback error codes; unknown codes are
    // shown truncated so a long/garbage query value can't blow up the banner.
    const oauthMessage = oauthError
        ? (m.login.oauthErrors[oauthError] ??
          m.login.oauthGenericError(oauthError.length > 60 ? oauthError.slice(0, 60) + '…' : oauthError))
        : null;

    return (
        <main className="flex min-h-[calc(100dvh-64px)] items-center justify-center bg-paper-muted px-4 py-12 sm:px-6">
            <div className="w-full max-w-[420px]">
                <header className="mb-8 flex flex-col items-center text-center">
                    <BrandLogo variant="primary-flat" size={32} />
                    {isPlatform && <p className="m-0 mt-3 text-sm text-minor-ink">One route. Every model.</p>}
                    <LocaleSwitcher className="mt-4" />
                </header>
                <Card className="w-full p-7 sm:p-8">
                    <div className="mb-7">
                        <h1 className="m-0 font-display text-2xl font-semibold leading-tight text-navy">
                            {m.login.heading}
                        </h1>
                        <p className="m-0 mt-2 text-sm text-muted-ink">{m.login.subtitle(tenant.brand_name)}</p>
                    </div>
                    {oauthMessage ? (
                        <div className="mb-4">
                            <FormError severity="banner">{oauthMessage}</FormError>
                        </div>
                    ) : null}
                    <Suspense fallback={<p className="text-sm text-muted-ink">{m.loading}</p>}>
                        <LoginForm
                            next={next}
                            allowOAuth={isPlatform || tenant.status === 'active'}
                            requiresHumanVerification={isPlatform}
                            turnstileSiteKey={isPlatform ? getTurnstileSiteKey() : ''}
                        />
                    </Suspense>
                    {isPlatform && next !== '/become-partner' && (await isPublicPartnerActivationEnabled()) && (
                        <p className="m-0 mt-3 text-center text-sm">
                            <Link href="/become-partner" className="font-semibold text-brand-accent hover:underline">
                                {pickMessages(landingMessages, locale).header.partner}
                            </Link>
                        </p>
                    )}
                </Card>
            </div>
        </main>
    );
}
