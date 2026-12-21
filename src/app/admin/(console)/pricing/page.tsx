'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense, useState, type KeyboardEvent } from 'react';
import SimplePricing from '@/components/admin/SimplePricing';
import SaleRules from '@/components/admin/SaleRules';
import ClassifiedPricing from '@/components/admin/ClassifiedPricing';
import type { PricingCategory } from '@/lib/pricing-categories';
import { resolveLocale, type Locale } from '@/lib/locale';

const sections = ['unified', 'diagnostics'] as const;
type PricingSection = (typeof sections)[number];
const unifiedViews = ['models', 'baselines', 'rules', 'overview'] as const;
type UnifiedView = (typeof unifiedViews)[number];

function PricingWorkspace({
    isDark,
    locale,
    initialSection,
    initialUnifiedView,
    initialCategory,
}: {
    isDark: boolean;
    locale: Locale;
    initialSection: PricingSection;
    initialUnifiedView: UnifiedView;
    initialCategory?: PricingCategory;
}) {
    const en = locale === 'en';
    const [section, setSection] = useState<PricingSection>(initialSection);
    const [unifiedView, setUnifiedView] = useState<UnifiedView>(initialUnifiedView);
    const labels = {
        unified: en ? 'Unified pricing' : '统一定价',
        diagnostics: en ? 'Billing checks' : '计费核对',
    };
    const unifiedLabels = {
        models: en ? 'Model and variant prices' : '模型与规格价格',
        baselines: en ? 'Official price baselines' : '官方基础价',
        rules: en ? 'Sale rules' : '售卖规则',
        overview: en ? 'Price overview' : '价格总览',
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
    const handleUnifiedTabKey = (event: KeyboardEvent<HTMLButtonElement>, current: UnifiedView) => {
        const index = unifiedViews.indexOf(current);
        const nextByKey: Record<string, UnifiedView> = {
            ArrowLeft: unifiedViews[(index + unifiedViews.length - 1) % unifiedViews.length],
            ArrowRight: unifiedViews[(index + 1) % unifiedViews.length],
            Home: unifiedViews[0],
            End: unifiedViews[unifiedViews.length - 1],
        };
        const next = nextByKey[event.key];
        if (!next) return;
        event.preventDefault();
        setUnifiedView(next);
        event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`#pricing-unified-${next}`)?.focus();
    };

    return (
        <div>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                <h1 className="text-xl font-semibold">{en ? 'Model pricing' : '模型定价'}</h1>
                <div
                    role="tablist"
                    aria-label={en ? 'Pricing tools' : '定价工具'}
                    className={`grid w-full grid-cols-2 gap-1 rounded-lg p-1 sm:flex sm:w-auto ${isDark ? 'bg-slate-800' : 'bg-slate-100'}`}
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
                id="pricing-section-panel-unified"
                role="tabpanel"
                aria-labelledby="pricing-section-unified"
                hidden={section !== 'unified'}
            >
                <div
                    className="mb-3 flex flex-wrap gap-1"
                    role="tablist"
                    aria-label={en ? 'Pricing editors' : '定价编辑工具'}
                >
                    {unifiedViews.map((key) => (
                        <button
                            key={key}
                            type="button"
                            role="tab"
                            id={`pricing-unified-${key}`}
                            aria-controls={`pricing-unified-panel-${key}`}
                            aria-selected={unifiedView === key}
                            tabIndex={unifiedView === key ? 0 : -1}
                            onClick={() => setUnifiedView(key)}
                            onKeyDown={(event) => handleUnifiedTabKey(event, key)}
                            className={tabClass(unifiedView === key)}
                        >
                            {unifiedLabels[key]}
                        </button>
                    ))}
                </div>
                <div
                    id="pricing-unified-panel-models"
                    role="tabpanel"
                    aria-labelledby="pricing-unified-models"
                    hidden={unifiedView !== 'models'}
                >
                    {section === 'unified' && unifiedView === 'models' && (
                        <ClassifiedPricing isDark={isDark} en={en} initialCategory={initialCategory} />
                    )}
                </div>
                <div
                    id="pricing-unified-panel-baselines"
                    role="tabpanel"
                    aria-labelledby="pricing-unified-baselines"
                    hidden={unifiedView !== 'baselines'}
                >
                    {section === 'unified' && unifiedView === 'baselines' && (
                        <SimplePricing isDark={isDark} en={en} mode="baselines" />
                    )}
                </div>
                <div
                    id="pricing-unified-panel-rules"
                    role="tabpanel"
                    aria-labelledby="pricing-unified-rules"
                    hidden={unifiedView !== 'rules'}
                >
                    {section === 'unified' && unifiedView === 'rules' && <SaleRules isDark={isDark} />}
                </div>
                <div
                    id="pricing-unified-panel-overview"
                    role="tabpanel"
                    aria-labelledby="pricing-unified-overview"
                    hidden={unifiedView !== 'overview'}
                >
                    {section === 'unified' && unifiedView === 'overview' && (
                        <SimplePricing isDark={isDark} en={en} mode="overview" />
                    )}
                </div>
            </div>
            <div
                id="pricing-section-panel-diagnostics"
                role="tabpanel"
                aria-labelledby="pricing-section-diagnostics"
                hidden={section !== 'diagnostics'}
            >
                {section === 'diagnostics' && <SimplePricing isDark={isDark} en={en} mode="diagnostics" />}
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
    const initialSection = requestedView === 'diagnostics' ? 'diagnostics' : 'unified';
    const initialUnifiedView: UnifiedView =
        requestedView === 'rules'
            ? 'rules'
            : requestedView === 'baselines'
              ? 'baselines'
              : requestedView === 'overview'
                ? 'overview'
                : 'models';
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
                initialUnifiedView={initialUnifiedView}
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
