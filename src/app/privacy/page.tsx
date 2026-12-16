import { LegalDocPage } from '@/components/LegalDocPage';
import { tenantPageTitle } from '@/lib/tenant/metadata';

export const dynamic = 'force-dynamic';
export async function generateMetadata() {
    return { title: await tenantPageTitle('隐私政策 — LLmRoute') };
}

export default async function PrivacyPage() {
    return <LegalDocPage file="privacy-policy.md" />;
}
