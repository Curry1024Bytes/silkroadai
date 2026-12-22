import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth/session';
import { getLocale } from '@/lib/i18n/server';
import { pickMessages } from '@/lib/i18n';
import { profileMessages } from '@/lib/i18n/messages/profile';
import { tenantPageTitle } from '@/lib/tenant/metadata';
import { ProfileForm } from './profile-form';

export async function generateMetadata() {
    return { title: await tenantPageTitle(pickMessages(profileMessages, await getLocale()).heading) };
}

export default async function ProfilePage() {
    const req = new NextRequest('http://internal/settings/profile', { headers: await headers() });
    const [user, locale] = await Promise.all([getCurrentUser(req), getLocale()]);
    if (!user || user.status !== 'active') redirect('/login');
    const m = pickMessages(profileMessages, locale);

    return (
        <div>
            <h1 className="text-2xl font-semibold text-navy">{m.heading}</h1>
            <p className="mt-2 text-sm text-muted-ink">{m.intro}</p>
            <ProfileForm email={user.email} initialNickname={user.nickname} />
        </div>
    );
}
