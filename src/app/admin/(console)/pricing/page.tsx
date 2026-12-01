'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense, useState, type KeyboardEvent } from 'react';
import PayPageLayout from '@/components/PayPageLayout';
import SimplePricing from '@/components/admin/SimplePricing';
import SaleRules from '@/components/admin/SaleRules';
import SdSpecialPricing from '@/components/admin/SdSpecialPricing';
import { resolveLocale, type Locale } from '@/lib/locale';

/**
 * 定价按计费方式管理：
 *  - 现有定价:模型基础价 + 档次倍率,同步写 new-api 并回读核对。日常改价走这里。
 *  - 售卖规则:按客户/模型的折扣,编译成分组倍率。未纳管任何计费分组时只是只读视图。
 *  - SD 特惠：按秒维护每个规格的采购价和零售价。
 * 原「按成本加价」与「发布任务」走 V1–V7 签名发布链路,2026-11-08 已连同该链路拆除
 * (见 docs/2026-11-08-拆除签名发布链路.md):它的持久化核验只接受 mysql://,而生产
 * new-api 是 PostgreSQL,调度器也从未启动,三张发布表一直是空的。
 */
const sections = ['simple', 'sd-special', 'rules'] as const;
type PricingSection = (typeof sections)[number];

function PricingWorkspace({
    isDark,
    locale,
    initialSection,
}: {
    isDark: boolean;
    locale: Locale;
    initialSection: PricingSection;
}) {
    const en = locale === 'en';
    const [section, setSection] = useState<PricingSection>(initialSection);
    const labels = {
        simple: en ? 'Current pricing' : '现有定价',
        'sd-special': en ? 'SD Special pricing' : 'SD 特惠定价',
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
                id="pricing-section-panel-simple"
                role="tabpanel"
                aria-labelledby="pricing-section-simple"
                hidden={section !== 'simple'}
            >
                <p className={`mb-4 text-xs ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                    {en
                        ? 'Customer price = model price × tier ratio. Edit a single model in Model base prices or a whole tier in Tiers & margin.'
                        : '客户实付 = 模型价格 × 档次倍率。改单个模型请用「模型基础价」，改整档请用「档次与利润」。'}
                </p>
                <SimplePricing isDark={isDark} en={en} />
            </div>
            <div
                id="pricing-section-panel-sd-special"
                role="tabpanel"
                aria-labelledby="pricing-section-sd-special"
                hidden={section !== 'sd-special'}
            >
                {section === 'sd-special' && <SdSpecialPricing isDark={isDark} en={en} />}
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
    // Links to the removed tabs (view=cost / view=jobs) land on the live one.
    const initialSection = sections.find((section) => section === searchParams.get('view')) ?? 'simple';

    return (
        <PayPageLayout
            isDark={isDark}
            isEmbedded={isEmbedded}
            maxWidth="full"
            title={en ? 'Pricing' : '模型定价'}
            subtitle={en ? 'Manage customer prices and sale rules' : '管理客户售价与售卖规则'}
            locale={locale}
        >
            <PricingWorkspace isDark={isDark} locale={locale} initialSection={initialSection} />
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
