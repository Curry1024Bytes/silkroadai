'use client';

import { useLocale, useMessages } from '@/lib/i18n/client';
import { partnerMessages } from '@/lib/i18n/messages/partner';
import { PartnerModelPrices } from '@/components/partner/PartnerModelPrices';

export default function PartnerPricingPage() {
    const m = useMessages(partnerMessages);
    const locale = useLocale();

    return (
        <div className="mx-auto max-w-6xl space-y-6 p-6">
            <h1 className="text-2xl font-bold text-portal-ink">{m.pricing.title}</h1>
            <PartnerModelPrices endpoint="/api/partner/model-prices" side="retail" locale={locale} />
        </div>
    );
}
