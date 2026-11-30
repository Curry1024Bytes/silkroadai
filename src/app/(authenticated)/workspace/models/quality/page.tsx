import { ModelQualityPage } from '@/app/models/quality/quality-page';

export { generateMetadata } from '@/app/models/quality/page';

export const dynamic = 'force-dynamic';

export default async function WorkspaceQualityPage() {
    return ModelQualityPage({ embedded: true });
}
