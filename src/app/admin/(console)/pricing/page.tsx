'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense, useState, type KeyboardEvent } from 'react';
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
        diagnostics: en ? 'Billing checks' : '计费核对与基准',
        rules: en ? 'Sale rules' : '售卖规则',
    };

    const tabClass = (active: boolean) =>
        `min-h-11 cursor-pointer rounded-md px-1.5 py-1 text-xs font-medium transition-colors sm:px-4 sm:text-sm ${active ? 'bg-emerald-700 text-white' : isDark ? 'text-slate-200 hover:bg-slate-700' : 'text-slate-700 hover:bg-slate-200/60'}`;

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
            <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                <h1 className="text-xl font-semibold">{en ? 'Model pricing' : '模型定价'}</h1>
                <div
                    role="tablist"
                    aria-label={en ? 'Pricing tools' : '定价工具'}
                    className={`grid w-full grid-cols-[1fr_1.4fr_1fr] gap-1 rounded-lg p-1 sm:flex sm:w-auto ${isDark ? 'bg-slate-800' : 'bg-slate-100'}`}
                >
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
    const requestedView = searchParams.get('view');
    const initialSection = sections.find((section) => section === requestedView) ?? 'classified';
    const initialCategory = requestedView === 'sd-special' ? 'second' : undefined;

    return (
        <div
            data-theme={isDark ? 'dark' : 'light'}
            className={`min-h-screen min-w-0 p-3 sm:p-6 ${isEmbedded ? '' : 'lg:px-8'} ${isDark ? 'bg-slate-900 text-slate-100' : 'bg-white text-slate-900'}`}
        >
            <PricingWorkspace
                isDark={isDark}
                locale={locale}
                initialSection={initialSection}
                initialCategory={initialCategory}
            />
        </div>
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
