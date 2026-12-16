import { LegalDocPage } from '@/components/LegalDocPage';
import { tenantPageTitle } from '@/lib/tenant/metadata';

export const dynamic = 'force-dynamic';
export async function generateMetadata() {
    return { title: await tenantPageTitle('退款政策 — LLmRoute') };
}

export default async function RefundPage() {
    return <LegalDocPage file="refund-policy.md" />;
}
