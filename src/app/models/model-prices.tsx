'use client';

import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import type { ModelEntry, TypeName } from '@/lib/models/categorize';
import { BillingGroupLabel } from '@/components/admin/BillingGroupLabel';
import type { BrowserTier } from '@/lib/models/catalog-browser-types';
import type { TierPricing } from '@/lib/models/machine-catalog';
import {
    formatTieredPrice,
    isUniformPricingDetails,
    tieredPricingConditionLabel,
} from '@/lib/models/tiered-pricing-details';
import CatalogMediaPriceDetails from '@/components/CatalogMediaPriceDetails';
import { catalogRequestMultiplierLines } from '@/lib/models/catalog-pricing-details';
import { useLocale, useMessages } from '@/lib/i18n/client';
import { modelsMessages } from '@/lib/i18n/messages/models';

export function PriceProvenanceNote({ price }: { price: TierPricing | null }) {
    const locale = useLocale();
    const provenance = price?.price_provenance;
    const customer = price?.customer_pricing;
    const zh = locale === 'zh';
    if (customer?.condition_overrides) {
        return (
            <p
                className="m-0 mt-2 rounded-lg border border-brand-accent/60 bg-paper-muted px-3 py-2 text-xs font-medium text-navy"
                role="note"
            >
                {zh ? '规格专属定价，实际单价见计费明细。' : 'Condition-specific pricing. See individual rates.'}
            </p>
        );
    }
    if (customer && Number.isFinite(customer.multiplier) && customer.multiplier > 0) {
        const ratio = formatTieredPrice(customer.multiplier);
        const official = customer.official_multiplier;
        const publicOfficial = customer.public_official_multiplier;
        const scope =
            customer.scope === 'model' ? (zh ? '此模型专属' : 'Model-specific') : zh ? '分组专属' : 'Group-specific';
        return (
            <div
                role="note"
                aria-label={zh ? '您的专属定价' : 'Your exclusive pricing'}
                className="mt-2 rounded-lg border-2 border-brand-accent/60 bg-paper-muted px-3 py-2 text-navy"
            >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="rounded bg-brand-accent px-2 py-0.5 text-xs font-bold text-white">
                        {zh ? `专属倍率:${ratio}x` : `Exclusive multiplier: ${ratio}x`}
                    </span>
                </div>
                <p className="m-0 mt-1 text-xs leading-relaxed">
                    {scope}
                    {customer.basis === 'public' ? (zh ? `，标准价 × ${ratio}` : `; ${ratio} × standard price`) : null}
                    {customer.basis === 'official' && customer.multiplier <= 1
                        ? zh
                            ? `，按官方价 ${formatTieredPrice(customer.multiplier * 10)} 折计费`
                            : `; ${formatTieredPrice(customer.multiplier * 100)}% of official price`
                        : null}
                    {customer.basis === 'public' && official != null && Number.isFinite(official) && official > 0
                        ? zh
                            ? `，最终为官方价 × ${formatTieredPrice(official)}`
                            : `; final price is ${formatTieredPrice(official)} × official price`
                        : null}
                </p>
                {publicOfficial != null && Number.isFinite(publicOfficial) && publicOfficial > 0 && (
                    <p className="m-0 mt-1 text-xs leading-relaxed text-muted-ink">
                        {zh
                            ? `标准售价：官方价 × ${formatTieredPrice(publicOfficial)}`
                            : `Standard price: ${formatTieredPrice(publicOfficial)} × official price`}
                    </p>
                )}
            </div>
        );
    }
    if (!provenance?.verifiable || provenance.official == null || provenance.discount == null) return null;
    const discount = formatTieredPrice(provenance.discount * 10);
    return (
        <p className="m-0 mt-2 text-xs leading-relaxed text-emerald-700" role="note">
            {zh
                ? `当前标准售价为 ${discount} 折`
                : `Current standard sale price: ${formatTieredPrice(provenance.discount)} × official price`}
        </p>
    );
}

export function ModelPriceDialog({
    entry,
    tiers,
    prices,
    onClose,
}: {
    entry: ModelEntry;
    tiers: BrowserTier[];
    prices: Record<string, TierPricing | null>;
    onClose: () => void;
}) {
    const dialog = useRef<HTMLDialogElement>(null);
    const titleId = useId();
    useEffect(() => {
        const element = dialog.current;
        element?.showModal();
        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        return () => {
            element?.close();
            document.body.style.overflow = previousOverflow;
        };
    }, []);
    return (
        <dialog
            ref={dialog}
            aria-labelledby={titleId}
            onCancel={(event) => {
                event.preventDefault();
                onClose();
            }}
            onClick={(event) => {
                if (event.target === event.currentTarget) onClose();
            }}
            className="fixed inset-0 m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-3xl overflow-y-auto rounded-xl border border-brand-border bg-surface p-0 text-navy shadow-card-strong backdrop:bg-navy-strong/60 backdrop:backdrop-blur-sm"
        >
            <div>
                <header className="sticky top-0 z-10 flex items-start justify-between gap-3 border-b border-brand-border bg-surface px-5 py-4 sm:px-6">
                    <div className="min-w-0">
                        <h2 id={titleId} className="m-0 break-words text-lg font-semibold [overflow-wrap:anywhere]">
                            {entry.shortName}
                        </h2>
                        <p className="m-0 mt-1 text-xs text-muted-ink">完整价格 · 使用对应分组的 API Key 调用</p>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label="关闭价格详情"
                        className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent text-muted-ink hover:bg-paper-muted hover:text-navy"
                    >
                        <X size={20} aria-hidden="true" />
                    </button>
                </header>
                <div className="space-y-7 p-5 sm:p-6">
                    {tiers
                        .filter((row) => Object.hasOwn(prices, row.key))
                        .map((row) => (
                            <section key={row.key} aria-label={`${row.label}价格`}>
                                <h3 className="m-0 mb-3 break-words text-sm font-semibold text-navy">
                                    <BillingGroupLabel name={row.label} description={row.description} />
                                </h3>
                                <ModelTierPrices price={prices[row.key]} type={entry.type} />
                            </section>
                        ))}
                </div>
            </div>
        </dialog>
    );
}

export function ModelTierPrices({ price, type }: { price: TierPricing | null; type: TypeName }) {
    const { prices } = useMessages(modelsMessages);
    const en = useLocale() === 'en';
    if (!price) return <p className="m-0 text-sm text-muted-ink">{prices.unpriced}</p>;
    const details = price.billing_details;
    const customerNote = price.customer_pricing ? <PriceProvenanceNote price={price} /> : null;
    if (details && details.mode !== 'tiered_token')
        return (
            <>
                {customerNote}
                <CatalogMediaPriceDetails details={details} en={en} />
                {!price.customer_pricing && <PriceProvenanceNote price={price} />}
            </>
        );
    if (details && !isUniformPricingDetails(details)) {
        return (
            <>
                {customerNote}
                <p className="m-0 mb-3 text-xs leading-relaxed text-muted-ink">{prices.tieredIntro}</p>
                {catalogRequestMultiplierLines(details, en).map((line) => (
                    <p key={line} className="m-0 mb-3 text-xs leading-relaxed text-amber-700">
                        {line}
                    </p>
                ))}
                <div className="grid gap-3 sm:grid-cols-2">
                    {details.tiers.map((row) => (
                        <section key={row.name} className="rounded-lg bg-paper-muted p-4">
                            <h4 className="m-0 mb-3 text-xs font-medium text-navy">
                                {tieredPricingConditionLabel(row, en)}
                            </h4>
                            <TokenPriceRows rates={row.rates} />
                        </section>
                    ))}
                </div>
                {!price.customer_pricing && <PriceProvenanceNote price={price} />}
            </>
        );
    }
    const rates = details?.tiers[0].rates ?? {
        input: price.input_cny_per_1m,
        output: price.output_cny_per_1m,
        cache_read: null,
        cache_write: null,
        cache_write_1h: null,
        cache_write_12h: null,
    };
    const hasTokenRates = Object.values(rates).some((rate) => rate !== null);
    if (price.per_image_cny === null && !hasTokenRates)
        return <p className="m-0 text-sm text-muted-ink">{prices.unpriced}</p>;
    return (
        <>
            {customerNote}
            {details?.mode === 'tiered_token' &&
                catalogRequestMultiplierLines(details, en).map((line) => (
                    <p key={line} className="m-0 mb-2 text-xs text-amber-700">
                        {line}
                    </p>
                ))}
            {price.per_image_cny !== null && (
                <p className="m-0 mb-2 text-base font-semibold">
                    {`¥${formatTieredPrice(price.per_image_cny)}`}
                    <span className="text-xs font-normal text-muted-ink">
                        {' '}
                        / {type === 'image-gen' ? prices.perImage : prices.perRequest}
                    </span>
                </p>
            )}
            {hasTokenRates && (
                <>
                    <p className="m-0 mb-2 text-xs text-muted-ink">{prices.perMillionTokens}</p>
                    <TokenPriceRows rates={rates} />
                </>
            )}
            {!price.customer_pricing && <PriceProvenanceNote price={price} />}
        </>
    );
}

function TokenPriceRows({
    rates,
}: {
    rates: {
        input: number | null;
        output: number | null;
        cache_read: number | null;
        cache_write: number | null;
        cache_write_1h: number | null;
        cache_write_12h?: number | null;
        audio_input?: number | null;
    };
}) {
    const { prices } = useMessages(modelsMessages);
    const labels = [
        ['input', prices.input],
        ['output', prices.output],
        ['cache_read', prices.cacheRead],
        ['cache_write', rates.cache_write_1h !== null ? prices.cacheWrite5m : prices.cacheWrite],
        ['cache_write_1h', prices.cacheWrite1h],
        ['cache_write_12h', prices.cacheWrite12h],
        ['audio_input', prices.audioInput],
    ] as const;
    return (
        <dl className="m-0 space-y-2 text-sm">
            {labels.flatMap(([key, label]) => {
                const value = rates[key];
                return value == null
                    ? []
                    : [
                          <div key={key} className="flex justify-between gap-3">
                              <dt className="text-muted-ink">{label}</dt>
                              <dd className="m-0 break-all font-medium tabular-nums text-navy">
                                  {`¥${formatTieredPrice(value)}`}
                              </dd>
                          </div>,
                      ];
            })}
        </dl>
    );
}
