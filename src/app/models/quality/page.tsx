import { getLocale } from '@/lib/i18n/server';
import { pickMessages } from '@/lib/i18n';
import { qualityMessages } from './messages';
import { ModelQualityPage } from './quality-page';
import { tenantPageTitle } from '@/lib/tenant/metadata';

export const dynamic = 'force-dynamic';

export async function generateMetadata() {
    return { title: await tenantPageTitle(`${pickMessages(qualityMessages, await getLocale()).title} — LLmRoute`) };
}

export default async function QualityPage() {
    return ModelQualityPage({});
}
