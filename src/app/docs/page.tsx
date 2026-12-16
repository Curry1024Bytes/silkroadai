/** Public documentation route; authenticated users use /workspace/docs. */
import { docsDisplay } from '@/lib/partner/display-api';
import { getLocale } from '@/lib/i18n/server';
import { DocsContent, docsMetadata } from './docs-content';
import { tenantPageTitle } from '@/lib/tenant/metadata';

export async function generateMetadata() {
    const metadata = docsMetadata(await getLocale());
    return { ...metadata, title: await tenantPageTitle(metadata.title) };
}

export default async function DocsPage() {
    return <DocsContent {...await docsDisplay()} locale={await getLocale()} />;
}
