import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { NextRequest } from 'next/server';
import { PasswordForm } from '@/components/auth/PasswordForm';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { FormError } from '@/components/ui/FormError';
import { recentOAuthProvider } from '@/lib/auth/jwt';
import { getCurrentUser, getSessionCookie } from '@/lib/auth/session';
import { prisma } from '@/lib/db';
import { pickMessages } from '@/lib/i18n';
import { securityMessages } from '@/lib/i18n/messages/security';
import { getLocale } from '@/lib/i18n/server';

export default async function SecurityPage({ searchParams }: { searchParams: Promise<{ reauth?: string }> }) {
    const req = new NextRequest('http://internal/settings/security', { headers: await headers() });
    const [user, locale, query] = await Promise.all([getCurrentUser(req), getLocale(), searchParams]);
    if (!user || user.status !== 'active') redirect('/login');
    const m = pickMessages(securityMessages, locale);
    const hasPassword = user.password_hash !== null;
    const reauth = !hasPassword && !(await recentOAuthProvider(getSessionCookie(req)));
    const providers = reauth
        ? await prisma.oAuthAccount.findMany({
              where: { user_id: user.id, provider: { in: ['google', 'github'] } },
              select: { provider: true },
              distinct: ['provider'],
          })
        : [];
    return (
        <div className="max-w-lg space-y-5">
            <h1 className="text-2xl font-semibold text-navy">{m.heading}</h1>
            <Card className="p-5 sm:p-7">
                {reauth ? (
                    <div className="space-y-4">
                        <h2 className="text-lg font-semibold text-navy">{m.set}</h2>
                        <p className="break-all text-sm font-medium text-navy">{user.email}</p>
                        <p className="text-sm text-muted-ink">{m.verify}</p>
                        {query.reauth === 'failed' && <FormError>{m.wrongAccount}</FormError>}
                        {providers.map(({ provider }) => (
                            <Button block key={provider} href={`/api/auth/oauth/${provider}/start?reauth=1`}>
                                {m.verifyWith(provider === 'google' ? 'Google' : 'GitHub')}
                            </Button>
                        ))}
                    </div>
                ) : (
                    <PasswordForm email={user.email} hasPassword={hasPassword} />
                )}
            </Card>
        </div>
    );
}
