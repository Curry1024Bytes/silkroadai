'use client';

/**
 * Global footer.
 *
 * Renders at the bottom of every page via the root layout. Uses the W7
 * design system (paper-muted surface, brand-border top separator,
 * tokens-only colors). Slim — fits on one row at desktop, wraps on mobile.
 *
 * The resource links follow the current surface: public pages keep their
 * canonical URLs, while customer-console pages stay inside the authenticated
 * workspace shell.
 *
 * Asset note: brief (W7 P3) reads "footer paper.muted 底色 · 反白 logo".
 * paper-muted is a light neutral-green (#EEF3F1); the asset library's
 * "inverse" variant is white-on-dark and would render invisibly on it.
 * `primary-flat` is the asset cheat-sheet's recommended pick for light
 * backgrounds < 48px tall — keeping the brand gradient + ensuring the
 * wordmark is actually visible. If the operator wants a literal graphite
 * footer with inverse logo, this is one prop swap (paper-muted →
 * dark footer, this is one token/variant swap.
 */
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Logo } from '@/components/brand/Logo';
import { LocaleSwitcher } from '@/components/LocaleSwitcher';
import { useMessages } from '@/lib/i18n/client';
import { commonMessages } from '@/lib/i18n/messages/common';
import { BRAND_NAME, BRAND_TAGLINE, SUPPORT_EMAIL, SUPPORT_WECHAT } from '@/lib/public-config';
import type { TenantBrand } from '@/lib/tenant/resolve';

const CUSTOMER_WORKSPACE_ROOTS = [
    '/balance',
    '/chat',
    '/dashboard',
    '/image',
    '/keys',
    '/logs',
    '/reseller',
    '/settings',
    '/tools',
    '/usage',
    '/workspace',
] as const;

export function isCustomerWorkspacePath(pathname: string): boolean {
    return CUSTOMER_WORKSPACE_ROOTS.some((root) => pathname === root || pathname.startsWith(`${root}/`));
}

export function Footer({ brand }: { brand?: TenantBrand }) {
    const pathname = usePathname();
    const m = useMessages(commonMessages);
    const useWorkspaceLinks = isCustomerWorkspacePath(pathname);
    const year = new Date().getFullYear();
    if (useWorkspaceLinks) return null;

    return (
        <footer className="border-t border-brand-border bg-paper px-5 text-xs text-muted-ink sm:px-7">
            <div className="mx-auto w-full max-w-[1200px]">
                <div className="flex flex-col gap-5 py-6 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex items-center gap-3">
                        {brand ? (
                            <Link href="/" className="font-display text-sm font-semibold text-portal-ink">
                                {brand.brand_name}
                            </Link>
                        ) : (
                            <>
                                <Logo variant="primary-flat" size={22} />
                                <span className="text-minor-ink">{BRAND_TAGLINE}</span>
                            </>
                        )}
                    </div>

                    <nav className="flex flex-wrap items-center gap-x-5 gap-y-3" aria-label={m.nav.footerAria}>
                        <Link href="/models" className="no-underline transition-colors hover:text-navy">
                            {m.nav.models}
                        </Link>
                        <Link href="/docs" className="no-underline transition-colors hover:text-navy">
                            {m.nav.docs}
                        </Link>
                        <Link href="/terms" className="no-underline transition-colors hover:text-navy">
                            {m.footer.terms}
                        </Link>
                        <Link href="/privacy" className="no-underline transition-colors hover:text-navy">
                            {m.footer.privacy}
                        </Link>
                        <Link href="/refund" className="no-underline transition-colors hover:text-navy">
                            {m.footer.refund}
                        </Link>
                    </nav>
                </div>

                <div className="flex flex-col gap-3 border-t border-brand-border py-4 text-minor-ink sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                        <SupportContacts
                            wechat={brand ? brand.support_wechat : SUPPORT_WECHAT}
                            email={brand ? brand.support_email : SUPPORT_EMAIL}
                        />
                    </div>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                        <span>
                            © {year} {brand?.brand_name ?? BRAND_NAME}
                        </span>
                        <LocaleSwitcher />
                    </div>
                </div>
            </div>
        </footer>
    );
}

export function SupportContacts({ wechat, email }: { wechat: string | null; email: string | null }) {
    const m = useMessages(commonMessages);
    return (
        <>
            {wechat && (
                <span>
                    {m.footer.wechat} <code className="font-mono text-xs text-muted-ink">{wechat}</code>
                </span>
            )}
            {email && (
                <a href={`mailto:${email}`} className="break-all text-muted-ink no-underline hover:text-brand-accent">
                    {email}
                </a>
            )}
        </>
    );
}
