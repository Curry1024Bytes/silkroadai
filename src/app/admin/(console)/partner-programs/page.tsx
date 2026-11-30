import { Suspense } from 'react';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { NextRequest } from 'next/server';
import { resolveAdmin } from '@/lib/admin/auth';
import { getPartnerProgramSettings } from '@/lib/partner-programs';
import { ProgramSettings } from './program-settings';

export const dynamic = 'force-dynamic';

export default async function PartnerProgramsPage() {
    const request = new NextRequest('http://internal/admin/partner-programs', {
        headers: { cookie: (await headers()).get('cookie') ?? '' },
    });
    if (!(await resolveAdmin(request, 'superadmin'))) redirect('/admin');

    const settings = await getPartnerProgramSettings();
    return (
        <Suspense>
            <ProgramSettings initial={settings} />
        </Suspense>
    );
}
