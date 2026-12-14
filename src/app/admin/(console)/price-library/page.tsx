import { PLATFORM_TENANT_ID, tenantForInsert } from '@/lib/admin/tenant-scope';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { NextRequest } from 'next/server';
import { resolveAdmin } from '@/lib/admin/auth';
import { getLocale } from '@/lib/i18n/server';
import { PriceLibrary } from './price-library';

export const dynamic = 'force-dynamic';

export default async function PriceLibraryAdminPage() {
    const request = new NextRequest('http://internal/admin/price-library', {
        headers: { cookie: (await headers()).get('cookie') ?? '' },
    });
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin || tenantForInsert(admin) !== PLATFORM_TENANT_ID) redirect('/admin');
    return <PriceLibrary locale={await getLocale()} />;
}
