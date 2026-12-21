import '@/app/(authenticated)/partner/partner.css';
import { getLocale } from '@/lib/i18n/server';
import { getDemoPage } from '@/lib/partner/demo-page';
import { DemoScreen } from './screen';

export const dynamic = 'force-dynamic';
export const metadata = { robots: { index: false, follow: false } };

export default async function PartnerDemoPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
    const [demo, locale, { tab }] = await Promise.all([getDemoPage(), getLocale(), searchParams]);
    const initialTab = tab === 'customers' || tab === 'earnings' || tab === 'wallet' ? tab : 'dashboard';
    return (
        <main className="partner-workspace flex-1 bg-portal-canvas px-4 pb-10 sm:px-8">
            <div className="mx-auto max-w-6xl">
                <DemoScreen initial={demo?.info ?? null} locale={locale} initialTab={initialTab} />
            </div>
        </main>
    );
}
