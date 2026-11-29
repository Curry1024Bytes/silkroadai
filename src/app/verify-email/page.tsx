import { Suspense } from 'react';
import { BrandLogo } from '@/components/brand/BrandLogo';
import { getLocale } from '@/lib/i18n/server';
import { pickMessages } from '@/lib/i18n';
import { authMessages } from '@/lib/i18n/messages/auth';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { getCurrentTenant } from '@/lib/tenant/resolve';
import { VerifyEmailRunner } from './verify-email-runner';

export async function generateMetadata() {
    const [locale, tenant] = await Promise.all([getLocale(), getCurrentTenant()]);
    return { title: pickMessages(authMessages, locale).verify.pageTitle(tenant.brand_name) };
}

export default async function VerifyEmailPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
    const [locale, tenant] = await Promise.all([getLocale(), getCurrentTenant()]);
    const m = pickMessages(authMessages, locale);
    return (
        <main
            style={{
                minHeight: '100vh',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: '#f3f6f5',
                padding: 24,
            }}
        >
            <div
                style={{
                    maxWidth: 420,
                    width: '100%',
                    background: '#fff',
                    padding: 32,
                    borderRadius: 8,
                    boxShadow: '0 2px 8px rgba(0,0,0,0.06)',
                }}
            >
                <header style={{ marginBottom: 24 }}>
                    <BrandLogo variant="primary" size={28} />
                    {tenant.id === PLATFORM_TENANT_ID && (
                        <p style={{ margin: '6px 0 0', fontSize: 12, color: '#53645f' }}>One route. Every model.</p>
                    )}
                </header>
                <h2 style={{ fontSize: 16, color: '#0e1715', margin: '0 0 16px' }}>{m.verify.heading}</h2>
                <Suspense fallback={<p>{m.loading}</p>}>
                    <VerifyEmailRunnerWrapper searchParamsPromise={searchParams} missingToken={m.verify.missingToken} />
                </Suspense>
            </div>
        </main>
    );
}

async function VerifyEmailRunnerWrapper({
    searchParamsPromise,
    missingToken,
}: {
    searchParamsPromise: Promise<{ token?: string }>;
    missingToken: string;
}) {
    const { token } = await searchParamsPromise;
    if (!token) {
        return <p style={{ color: 'var(--color-status-error-text)' }}>{missingToken}</p>;
    }
    return <VerifyEmailRunner token={token} />;
}
