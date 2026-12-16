import type { Metadata } from 'next';
import type { CSSProperties } from 'react';
import { Inter, Manrope } from 'next/font/google';
import './globals.css';
import { Footer } from '@/components/Footer';
import { htmlLang, pickMessages } from '@/lib/i18n';
import { LocaleProvider } from '@/lib/i18n/client';
import { getLocale } from '@/lib/i18n/server';
import { commonMessages } from '@/lib/i18n/messages/common';
import { BRAND_NAME } from '@/lib/public-config';
import { getCurrentTenant, tenantBrand } from '@/lib/tenant/resolve';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { headers } from 'next/headers';
import { tenantIconUrl } from '@/lib/tenant/metadata';

/**
 * Inter loaded once at the root layout — applies to every route in the
 * app, both authenticated and public. W7 P3 sweep: previously only the
 * landing page imported it locally, so non-landing routes briefly
 * flashed system-ui before any cached `Inter` showed up (FOUT). Hoisting
 * the import here means Next bakes a `font-display: swap` <link> into
 * every page's <head>, and the @theme `--font-sans` token (which lists
 * Inter first) actually resolves.
 *
 * `display: 'swap'` lets the system fallback render immediately; the
 * woff2 swaps in once it's loaded. `variable: '--font-inter'` exposes
 * a CSS var the body className can hook on to ensure Tailwind's
 * `font-sans` utility resolves to the loaded font (not the fallback
 * stack alone).
 */
const inter = Inter({
    subsets: ['latin'],
    display: 'swap',
    weight: ['400', '500', '600', '700'],
    variable: '--font-inter',
});

const manrope = Manrope({
    subsets: ['latin'],
    display: 'swap',
    variable: '--font-manrope',
});

export async function generateMetadata(): Promise<Metadata> {
    // W5 D5: was "Sub2API Recharge" (W1 sub2apipay legacy). Pages override
    // their own titles in their `metadata` exports; this is just the fallback.
    const [locale, tenant, requestHeaders] = await Promise.all([getLocale(), getCurrentTenant(), headers()]);
    const m = pickMessages(commonMessages, locale);
    const brandName = tenant.id === PLATFORM_TENANT_ID ? BRAND_NAME : tenant.brand_name;
    return {
        metadataBase: new URL(process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://llmroute.club'),
        title: brandName,
        description: m.brand.siteDescription,
        applicationName: brandName,
        icons: {
            icon: [{ url: tenantIconUrl(tenant, requestHeaders, 64), type: 'image/png', sizes: '64x64' }],
            apple: [{ url: tenantIconUrl(tenant, requestHeaders, 180), type: 'image/png', sizes: '180x180' }],
        },
    };
}

export default async function RootLayout({
    children,
}: Readonly<{
    children: React.ReactNode;
}>) {
    // Site locale: portal_locale cookie → Accept-Language → zh. Server components
    // call getLocale() themselves; client islands read <LocaleProvider>. See
    // src/lib/i18n/README.md.
    const [locale, tenant] = await Promise.all([getLocale(), getCurrentTenant()]);
    const brand = tenant.id === PLATFORM_TENANT_ID ? undefined : tenantBrand(tenant);
    const brandStyle = brand?.primary_color
        ? ({
              '--color-brand-accent': brand.primary_color,
              '--color-portal-gold': brand.primary_color,
          } as CSSProperties)
        : undefined;

    // W5 D5: body is a column flex so Footer pins to bottom even on short
    // pages. The wrapper div around children takes flex: 1 so its content
    // (which often has its own min-height: 100vh) still fills the viewport.
    // <LocaleProvider> deliberately wraps <html> rather than sitting inside
    // <body>: with the client boundary as a direct child of <body>, Next 16 dev
    // reported a hydration mismatch (client expected the flex wrapper where the
    // server DOM had <main>) — wrapping the root element keeps the server/client
    // trees aligned. Verified in-browser 2026-10-27; a context provider emits no
    // DOM so the markup is identical either way.
    return (
        <LocaleProvider locale={locale}>
            <html lang={htmlLang(locale)} className={`${inter.variable} ${manrope.variable}`}>
                <body
                    className="antialiased"
                    style={{ display: 'flex', flexDirection: 'column', minHeight: '100vh', ...brandStyle }}
                >
                    <div style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>{children}</div>
                    <Footer brand={brand} />
                </body>
            </html>
        </LocaleProvider>
    );
}
