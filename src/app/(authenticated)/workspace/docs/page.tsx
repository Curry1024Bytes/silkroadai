import { tenantPageTitle } from '@/lib/tenant/metadata';
import { docsDisplay } from '@/lib/partner/display-api';
import { getLocale } from '@/lib/i18n/server';
import { DocsContent, docsMetadata } from '@/app/docs/docs-content';

export async function generateMetadata() {
    return { title: await tenantPageTitle(docsMetadata(await getLocale()).title) };
}

export default async function WorkspaceDocsPage() {
    return <DocsContent {...await docsDisplay()} embedded locale={await getLocale()} />;
}
