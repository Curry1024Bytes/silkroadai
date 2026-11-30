import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { NextRequest } from 'next/server';
import { resolveAdmin } from '@/lib/admin/auth';
import { getLocale } from '@/lib/i18n/server';
import { QualitySettings } from './quality-settings';

export const dynamic = 'force-dynamic';

export default async function ModelQualityAdminPage() {
    const request = new NextRequest('http://internal/admin/model-quality', {
        headers: { cookie: (await headers()).get('cookie') ?? '' },
    });
    if (!(await resolveAdmin(request, 'superadmin'))) redirect('/admin');
    return <QualitySettings locale={await getLocale()} />;
}
