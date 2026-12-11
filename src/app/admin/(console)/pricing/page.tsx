'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense, useState, type KeyboardEvent } from 'react';
import PayPageLayout from '@/components/PayPageLayout';
import SimplePricing from '@/components/admin/SimplePricing';
import SaleRules from '@/components/admin/SaleRules';
import ClassifiedPricing from '@/components/admin/ClassifiedPricing';
import type { PricingCategory } from '@/lib/pricing-categories';
import { resolveLocale, type Locale } from '@/lib/locale';

const sections = ['classified', 'diagnostics', 'rules'] as const;
type PricingSection = (typeof sections)[number];

function PricingWorkspace({
    isDark,
    locale,
    initialSection,
    initialCategory,
}: {
    isDark: boolean;
    locale: Locale;
    initialSection: PricingSection;
    initialCategory?: PricingCategory;
}) {
    const en = locale === 'en';
    const [section, setSection] = useState<PricingSection>(initialSection);
    const labels = {
        classified: en ? 'Model pricing' : '统一定价',
        diagnostics: en ? 'Billing and reference prices' : '计费核对与基准',
        rules: en ? 'Sale rules' : '售卖规则',
    };

    const tabClass = (active: boolean) =>
        `min-h-11 rounded-lg border px-4 py-2 text-sm font-medium ${active ? 'border-emerald-600 bg-emerald-600 text-white' : isDark ? 'border-slate-600 text-slate-200 hover:bg-slate-800' : 'border-slate-300 text-slate-700 hover:bg-slate-100'}`;

    const handleTabKey = (event: KeyboardEvent<HTMLButtonElement>, current: PricingSection) => {
        const index = sections.indexOf(current);
        const nextByKey: Record<string, PricingSection> = {
            ArrowLeft: sections[(index + sections.length - 1) % sections.length],
            ArrowRight: sections[(index + 1) % sections.length],
            Home: sections[0],
            End: sections[sections.length - 1],
        };
        const next = nextByKey[event.key];
        if (!next) return;
        event.preventDefault();
        setSection(next);
        event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`#pricing-section-${next}`)?.focus();
    };

    return (
        <div>
            <div role="tablist" aria-label={en ? 'Pricing tools' : '定价工具'} className="mb-5 flex flex-wrap gap-2">
                {sections.map((key) => (
                    <button
                        key={key}
                        type="button"
                        role="tab"
                        id={`pricing-section-${key}`}
                        aria-controls={`pricing-section-panel-${key}`}
                        aria-selected={section === key}
                        tabIndex={section === key ? 0 : -1}
                        onClick={() => setSection(key)}
                        onKeyDown={(event) => handleTabKey(event, key)}
                        className={tabClass(section === key)}
                    >
                        {labels[key]}
                    </button>
                ))}
            </div>
            <div
                id="pricing-section-panel-classified"
                role="tabpanel"
                aria-labelledby="pricing-section-classified"
                hidden={section !== 'classified'}
            >
                <ClassifiedPricing isDark={isDark} en={en} initialCategory={initialCategory} />
            </div>
            <div
                id="pricing-section-panel-diagnostics"
                role="tabpanel"
                aria-labelledby="pricing-section-diagnostics"
                hidden={section !== 'diagnostics'}
            >
                {section === 'diagnostics' && <SimplePricing isDark={isDark} en={en} mode="diagnostics" />}
            </div>
            <div
                id="pricing-section-panel-rules"
                role="tabpanel"
                aria-labelledby="pricing-section-rules"
                hidden={section !== 'rules'}
            >
                {section === 'rules' && <SaleRules isDark={isDark} />}
            </div>
        </div>
    );
}

function PricingContent() {
    const searchParams = useSearchParams();
    const isDark = searchParams.get('theme') === 'dark';
    const isEmbedded = (searchParams.get('ui_mode') || 'standalone') === 'embedded';
    const locale = resolveLocale(searchParams.get('lang'));
    const en = locale === 'en';
    const requestedView = searchParams.get('view');
    const initialSection = sections.find((section) => section === requestedView) ?? 'classified';
    const initialCategory = requestedView === 'sd-special' ? 'second' : undefined;

    return (
        <PayPageLayout
            isDark={isDark}
            isEmbedded={isEmbedded}
            maxWidth="full"
            title={en ? 'Pricing' : '模型定价'}
            subtitle={en ? 'Manage purchase and retail prices by billing type' : '按计费方式管理采购价、主站售价与毛利'}
            locale={locale}
        >
            <PricingWorkspace
                isDark={isDark}
                locale={locale}
                initialSection={initialSection}
                initialCategory={initialCategory}
            />
        </PayPageLayout>
    );
}

function PricingPageFallback() {
    const searchParams = useSearchParams();
    const locale = resolveLocale(searchParams.get('lang'));

    return (
        <div className="flex min-h-screen items-center justify-center">
            <div className="text-slate-500">{locale === 'en' ? 'Loading...' : '加载中...'}</div>
        </div>
    );
}

export default function PricingPage() {
    return (
        <Suspense fallback={<PricingPageFallback />}>
            <PricingContent />
        </Suspense>
    );
}
