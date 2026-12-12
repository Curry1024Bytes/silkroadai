'use client';

import { useLocale, useMessages } from '@/lib/i18n/client';
import { partnerMessages } from '@/lib/i18n/messages/partner';
import { PartnerModelPrices } from '@/components/partner/PartnerModelPrices';

export default function PartnerPricingPage() {
    const m = useMessages(partnerMessages);
    const locale = useLocale();

    return (
        <div className="mx-auto max-w-6xl space-y-5 p-4 sm:p-6">
            <header className="space-y-2">
                <h1 className="text-2xl font-semibold tracking-tight text-portal-ink">{m.pricing.title}</h1>
                <p className="max-w-3xl text-sm leading-6 text-portal-muted">
                    {locale === 'en'
                        ? 'Set customer prices by billing unit. Group settings are the default, while model and condition prices can override them.'
                        : '按模型计费单位设置客户售价。分组价格作为默认值，单模型或具体规格可以单独覆盖。'}
                </p>
            </header>
            <PartnerModelPrices endpoint="/api/partner/model-prices" side="retail" locale={locale} />
        </div>
    );
}
