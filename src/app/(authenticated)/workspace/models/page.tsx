import { ModelsCatalog } from '@/app/models/models-catalog';
import { getLocale } from '@/lib/i18n/server';
import { pickMessages } from '@/lib/i18n';
import { commonMessages } from '@/lib/i18n/messages/common';
import { tenantPageTitle } from '@/lib/tenant/metadata';

export const dynamic = 'force-dynamic';

export async function generateMetadata() {
    const title = pickMessages(commonMessages, await getLocale()).models.pageTitle;
    return { title: await tenantPageTitle(title) };
}

export default async function WorkspaceModelsPage() {
    return ModelsCatalog({ embedded: true });
}
