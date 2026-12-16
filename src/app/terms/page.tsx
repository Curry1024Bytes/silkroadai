import { LegalDocPage } from '@/components/LegalDocPage';
import { tenantPageTitle } from '@/lib/tenant/metadata';

export const dynamic = 'force-dynamic';
export async function generateMetadata() {
    return { title: await tenantPageTitle('服务条款 — LLmRoute') };
}

export default async function TermsPage() {
    return <LegalDocPage file="service-terms.md" />;
}
