import { cookies } from 'next/headers';
import { PasswordForm } from '@/components/auth/PasswordForm';
import { BrandLogo } from '@/components/brand/BrandLogo';
import { LocaleSwitcher } from '@/components/LocaleSwitcher';
import { Card } from '@/components/ui/Card';
import { authCookieName } from '@/lib/auth/cookie-policy';
import { readSignup, SIGNUP_COOKIE } from '@/lib/auth/oauth/pending-signup';
import { pickMessages } from '@/lib/i18n';
import { securityMessages } from '@/lib/i18n/messages/security';
import { getLocale } from '@/lib/i18n/server';
import { getCurrentTenant } from '@/lib/tenant/resolve';

export default async function SignupPasswordPage() {
    const [jar, tenant, locale] = await Promise.all([cookies(), getCurrentTenant(), getLocale()]);
    const signup = await readSignup(jar.get(authCookieName(SIGNUP_COOKIE))?.value);
    const m = pickMessages(securityMessages, locale);
    return (
        <main className="flex min-h-screen items-center justify-center bg-paper px-4 py-10">
            <Card className="w-full max-w-md p-6 sm:p-8">
                <header className="mb-6 flex items-center justify-between gap-3">
                    <BrandLogo variant="primary-flat" size={28} />
                    <LocaleSwitcher />
                </header>
                {!signup || signup.tenantId !== tenant.id ? (
                    <p role="alert">{m.expired}</p>
                ) : !tenant.signup_enabled || tenant.status !== 'active' ? (
                    <p role="alert">{m.disabled}</p>
                ) : (
                    <PasswordForm email={signup.email} signupId={signup.jti} />
                )}
                <a href="/login" className="mt-5 block text-center text-sm text-muted-ink hover:text-brand-accent">
                    {m.login}
                </a>
            </Card>
        </main>
    );
}
