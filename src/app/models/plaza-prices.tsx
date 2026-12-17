'use client';

import { Building2, Layers, Tag } from 'lucide-react';
import type { ReactNode } from 'react';
import { BillingGroupLabel } from '@/components/admin/BillingGroupLabel';
import type { TierPricing } from '@/lib/models/machine-catalog';
import type { PlazaPriceBreakdown } from '@/lib/models/plaza-types';
import type { TieredPricingDetails } from '@/lib/admin/pricing-publish-types';
import CatalogMediaPriceDetails from '@/components/CatalogMediaPriceDetails';
import type { PricingModel, TokenUnit } from '@newapi/features/pricing/types';
import { formatPlazaTokenAmount, plazaQuote } from '@/lib/models/plaza-pricing';
import { billingLabel, displayMultiplier } from '@/lib/models/tariff-display';
import type { ChannelGroupBillingUnit } from '@/lib/channel-group-billing-unit';
import { formatTieredPrice, tieredPricingConditionLabel } from '@/lib/models/tiered-pricing-details';
import {
    catalogRequestMultiplierLines,
    catalogScheduledDiscountLines,
    primaryTokenRates,
} from '@/lib/models/catalog-pricing-details';
import { useLocale } from '@/lib/i18n/client';
import { pickMessages } from '@/lib/i18n';
import { modelsMessages, translateSummaryLabel, type ModelsMessages } from '@/lib/i18n/messages/models';
import { PlazaReference } from './plaza-reference';
import { ModelTierPrices, PriceProvenanceNote } from './model-prices';

/** Shared by cards and table cells so the selected tariff never changes between views. */
export function PlazaPriceSummary({
    model,
    selectedGroup,
    tokenUnit = 'M',
}: {
    model: PricingModel;
    selectedGroup?: string;
    tokenUnit?: TokenUnit;
}) {
    const locale = useLocale();
    const m = pickMessages(modelsMessages, locale);
    const quote = plazaQuote(model, selectedGroup);
    const summary = quote?.summary;
    // A selected group's description already appears once beside the filters.
    const groupNote = quote?.tier && quote.tier.key !== selectedGroup ? quote.tier.description : undefined;
    const breakdown = quote?.tier ? model.portal?.breakdownByTier?.[quote.tier.key] : undefined;
    // `summary` labels come from catalog-price-summary.ts in Chinese; the unit check below
    // compares that source value, translation happens only at display time.
    const perToken = summary?.unit === '元 / 百万 token';
    const divisor = perToken && tokenUnit === 'K' ? 1000 : 1;
    const details = quote?.price?.billing_details;
    // Tiered token conditions come from tieredPricingConditionLabel, which has its own English form.
    const condition =
        locale === 'en' && details?.mode === 'tiered_token' && summary?.condition
            ? tieredPricingConditionLabel(details.tiers[0], true)
            : summary?.condition
              ? translateSummaryLabel(m, summary.condition)
              : null;
    return (
        <div
            className="col-span-full flex min-w-0 flex-col gap-2"
            aria-label={m.prices.summaryAria(quote?.tier?.label ?? null)}
        >
            {quote?.tier && (
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2">
                    <div className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-muted-foreground text-[10px] font-medium uppercase tracking-wide">
                            {locale === 'zh' ? '当前计费分组' : 'Priced group'}
                        </span>
                        <BillingGroupLabel
                            name={quote.tier.label}
                            className="text-sm whitespace-normal [overflow-wrap:anywhere]"
                        />
                    </div>
                    <PlazaMultiplierBadge
                        price={quote.price ?? null}
                        breakdown={breakdown}
                        groupMultiplier={quote.tier.multiplier}
                        billingUnits={quote.tier.billingUnits}
                        locale={locale}
                    />
                    {groupNote && (
                        <p className="text-muted-foreground m-0 line-clamp-2 w-full text-xs leading-5 whitespace-pre-line [overflow-wrap:anywhere]">
                            {groupNote}
                        </p>
                    )}
                </div>
            )}
            {summary ? (
                <>
                    <dl
                        className={`m-0 grid gap-x-4 gap-y-1 ${summary.rates.length === 1 ? 'grid-cols-1' : 'grid-cols-2'}`}
                    >
                        {summary.rates.map((rate) => (
                            <div key={rate.label} className="flex min-w-0 flex-col gap-1">
                                <dt className="text-muted-foreground text-xs leading-5">
                                    {translateSummaryLabel(m, rate.label)}
                                </dt>
                                <dd className="m-0 min-w-0 font-mono text-base leading-6 font-semibold tabular-nums [overflow-wrap:anywhere]">
                                    {`¥${perToken ? formatPlazaTokenAmount(rate.amount, tokenUnit) : formatTieredPrice(rate.amount)}`}
                                </dd>
                            </div>
                        ))}
                    </dl>
                    <p className="text-muted-foreground m-0 text-xs leading-5">
                        {divisor === 1000 ? m.prices.perThousandTokens : translateSummaryLabel(m, summary.unit)}
                    </p>
                    {condition && <p className="text-muted-foreground m-0 text-xs leading-relaxed">{condition}</p>}
                    {summary.note && (
                        <p className="text-muted-foreground m-0 text-xs leading-relaxed">
                            {translateSummaryLabel(m, summary.note)}
                        </p>
                    )}
                    {quote?.price?.customer_pricing?.condition_overrides && <PriceProvenanceNote price={quote.price} />}
                </>
            ) : (
                <p className="text-muted-foreground m-0 text-sm">{m.prices.unpriced}</p>
            )}
        </div>
    );
}

export function PlazaMultiplierBadge({
    price,
    breakdown,
    groupMultiplier,
    billingUnits,
    locale,
}: {
    price: TierPricing | null;
    breakdown?: PlazaPriceBreakdown;
    groupMultiplier?: number;
    billingUnits?: ChannelGroupBillingUnit[];
    locale: string;
}) {
    const zh = locale === 'zh';
    if (!price) return null;
    const customer = price.customer_pricing;
    const hasGroupMultiplier = displayMultiplier(groupMultiplier);
    let pricingBadge: ReactNode = null;

    if (customer?.condition_overrides) {
        pricingBadge = (
            <span className="inline-flex shrink-0 items-center rounded-md border border-warning/30 bg-warning/10 px-2 py-1 text-[10px] text-warning-foreground">
                {zh ? '规格专属定价' : 'Condition-specific pricing'}
            </span>
        );
    } else if (customer && Number.isFinite(customer.multiplier) && customer.multiplier > 0) {
        const label =
            customer.basis === 'official'
                ? zh
                    ? '官方价倍率'
                    : 'Official-price multiplier'
                : customer.scope === 'tier'
                  ? zh
                      ? '专属分组倍率'
                      : 'Exclusive group multiplier'
                  : zh
                    ? '模型专属倍率'
                    : 'Model-specific multiplier';
        const basis =
            customer.basis === 'public'
                ? zh
                    ? '相对标准售价'
                    : 'of standard price'
                : zh
                  ? '相对官方价'
                  : 'of official price';
        pricingBadge = (
            <span
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-brand-accent/20 bg-brand-accent/5 px-2 py-1 text-xs text-navy"
                title={`${label} · ${basis}`}
            >
                <strong className="font-mono tabular-nums">
                    {zh
                        ? `专属倍率:${formatTieredPrice(customer.multiplier)}x`
                        : `Exclusive multiplier: ${formatTieredPrice(customer.multiplier)}x`}
                </strong>
            </span>
        );
    } else if (breakdown?.groupMultiplier != null && Number.isFinite(breakdown.groupMultiplier)) {
        pricingBadge = (
            <span
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-brand-accent/20 bg-brand-accent/5 px-2 py-1 text-xs text-navy"
                title={
                    zh
                        ? '标准售价相对于已核验官方参考价的倍率'
                        : 'Standard price relative to the verified official reference price'
                }
            >
                <span className="text-[10px] text-muted-ink">{zh ? '标准售价倍率' : 'Standard-price multiplier'}</span>
                <strong className="font-mono tabular-nums">×{formatTieredPrice(breakdown.groupMultiplier)}</strong>
            </span>
        );
    } else if (price?.price_provenance?.verifiable) {
        const discount = price.price_provenance.discount;
        if (discount != null && Number.isFinite(discount)) {
            pricingBadge = (
                <span
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-brand-accent/20 bg-brand-accent/5 px-2 py-1 text-xs text-navy"
                    title={
                        zh
                            ? '标准售价相对于已核验官方参考价的倍率'
                            : 'Standard price relative to the verified official reference price'
                    }
                >
                    <span className="text-[10px] text-muted-ink">
                        {zh ? '标准售价倍率' : 'Standard-price multiplier'}
                    </span>
                    <strong className="font-mono tabular-nums">×{formatTieredPrice(discount)}</strong>
                </span>
            );
        }
    }

    const unit = !hasGroupMultiplier && billingUnits ? billingLabel(billingUnits, !zh) : '';
    if (!pricingBadge && !hasGroupMultiplier && !unit) {
        pricingBadge = (
            <span
                className="inline-flex shrink-0 items-center rounded-md bg-muted px-2 py-1 text-[10px] text-muted-foreground"
                title={
                    zh
                        ? '相对于官方参考价的倍率未核验；当前报价为 Portal 最终售价。'
                        : 'The official-reference multiplier is unverified; the displayed rate is the final Portal price.'
                }
            >
                {zh ? '官方参考倍率未核验' : 'Official multiplier unverified'}
            </span>
        );
    }

    return (
        <span className="inline-flex max-w-full flex-wrap items-center justify-end gap-1.5">
            {hasGroupMultiplier && (
                <span
                    className="plaza-group-ratio inline-flex shrink-0 items-center gap-1.5 rounded-md border border-brand-accent/20 bg-brand-accent/5 px-2 py-1 text-xs text-navy"
                    title={
                        zh
                            ? '分组倍率与官方价折扣不同，显示的单价已是最终售价。'
                            : 'This group ratio is separate from the official-price discount. The displayed rate is final.'
                    }
                >
                    <span className="text-[10px] text-muted-ink">{zh ? '分组倍率' : 'Group ratio'}</span>
                    <strong className="font-mono tabular-nums">{`×${formatTieredPrice(groupMultiplier)}`}</strong>
                </span>
            )}
            {unit && (
                <span className="inline-flex shrink-0 items-center rounded-md border bg-muted/50 px-2 py-1 text-xs font-medium text-muted-foreground">
                    {unit}
                </span>
            )}
            {pricingBadge}
        </span>
    );
}

type RateKey = keyof TieredPricingDetails['tiers'][number]['rates'];

function tokenColumns(m: ModelsMessages): [RateKey, string][] {
    return [
        ['input', m.prices.input],
        ['output', m.prices.output],
        ['cache_read', m.prices.cacheRead],
        ['cache_write', m.prices.cacheWrite5m],
        ['cache_write_1h', m.prices.cacheWrite1h],
        ['cache_write_12h', m.prices.cacheWrite12h],
        ['audio_input', m.prices.audioInput],
    ];
}

function BaseTokenCards({ price, m }: { price: TierPricing; m: ModelsMessages }) {
    const details = price.billing_details;
    const rates = primaryTokenRates(details ?? null);
    const values = tokenColumns(m).map(([key, label]) => ({
        key,
        label,
        amount: rates
            ? rates[key]
            : key === 'input'
              ? price.input_cny_per_1m
              : key === 'output'
                ? price.output_cny_per_1m
                : null,
    }));
    const main = values.slice(0, 2).filter((value): value is typeof value & { amount: number } => value.amount != null);
    const cache = values.slice(2).filter((value): value is typeof value & { amount: number } => value.amount != null);
    return (
        <>
            {main.length > 0 && (
                <dl className="m-0 grid grid-cols-2 gap-2">
                    {main.map(({ key, label, amount }) => (
                        <div key={key} className="min-w-0 rounded-xl border border-slate-200 bg-white p-3">
                            <dt className="text-muted-foreground text-xs">{label}</dt>
                            <dd className="m-0 mt-1 flex flex-wrap items-baseline gap-x-1 [overflow-wrap:anywhere]">
                                <strong className="font-mono text-base font-bold tabular-nums">
                                    {`¥${formatTieredPrice(amount)}`}
                                </strong>
                                <span className="text-muted-foreground text-xs">/ 1M</span>
                            </dd>
                        </div>
                    ))}
                </dl>
            )}
            {cache.length > 0 && (
                <dl className="m-0 space-y-1 rounded-xl border border-slate-200 bg-white p-3 text-sm">
                    {cache.map(({ key, label, amount }) => (
                        <div key={key} className="flex justify-between gap-2">
                            <dt className="text-muted-foreground">{label}</dt>
                            <dd className="m-0 text-right font-mono tabular-nums [overflow-wrap:anywhere]">
                                {`¥${formatTieredPrice(amount)}`}{' '}
                                <span className="text-muted-foreground text-xs">/ 1M</span>
                            </dd>
                        </div>
                    ))}
                </dl>
            )}
        </>
    );
}

function TokenPriceTable({ details, m, en }: { details: TieredPricingDetails; m: ModelsMessages; en: boolean }) {
    const columns = tokenColumns(m).filter(([key]) => details.tiers.some((row) => row.rates[key] != null));
    const notes = [
        ...catalogRequestMultiplierLines(details, en),
        ...(details.scheduled_discount ? catalogScheduledDiscountLines(details.scheduled_discount, en) : []),
    ];
    return (
        <>
            <div className="max-w-full overflow-x-auto">
                <table className="w-full border-collapse text-sm @max-xl/details:block">
                    <thead className="border-b bg-slate-50 text-xs text-slate-600 @max-xl/details:sr-only">
                        <tr>
                            <th scope="col" className="px-2 py-2 text-left font-medium">
                                {m.prices.tier}
                            </th>
                            {columns.map(([key, label]) => (
                                <th
                                    key={key}
                                    scope="col"
                                    className="px-2 py-2 text-right font-medium whitespace-nowrap"
                                >
                                    {label}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody className="@max-xl/details:block">
                        {details.tiers.map((row) => (
                            <tr
                                key={row.name}
                                className="border-b last:border-b-0 hover:bg-blue-50/50 @max-xl/details:block @max-xl/details:px-4 @max-xl/details:py-3"
                            >
                                <th
                                    scope="row"
                                    className="p-2 text-left font-medium @max-xl/details:flex @max-xl/details:flex-wrap @max-xl/details:items-center @max-xl/details:gap-1.5 @max-xl/details:p-0 @max-xl/details:pb-2"
                                >
                                    <span className="inline-block rounded-md bg-blue-50 px-2 py-0.5 text-xs text-blue-800 [overflow-wrap:anywhere]">
                                        {row.name}
                                    </span>
                                    {(row.min_input_tokens !== null || row.max_input_tokens !== null) && (
                                        <span className="text-muted-foreground block text-xs @xl/details:mt-1">
                                            {tieredPricingConditionLabel(row, en)}
                                        </span>
                                    )}
                                </th>
                                {columns.map(([key, label]) => (
                                    <td
                                        key={key}
                                        className="p-2 text-right font-mono tabular-nums @xl/details:whitespace-nowrap @max-xl/details:flex @max-xl/details:justify-between @max-xl/details:gap-2 @max-xl/details:px-0 @max-xl/details:py-0.5 @max-xl/details:[overflow-wrap:anywhere]"
                                    >
                                        <span
                                            aria-hidden
                                            className="text-left font-sans text-xs leading-5 text-slate-600 @xl/details:hidden"
                                        >
                                            {label}
                                        </span>
                                        {row.rates[key] == null ? '—' : `¥${formatTieredPrice(row.rates[key])}`}
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {notes.length > 0 && (
                <ul className="text-muted-foreground m-0 space-y-1 px-3 py-2 text-xs">
                    {notes.map((line, index) => (
                        <li key={index}>{line}</li>
                    ))}
                </ul>
            )}
        </>
    );
}

export function PlazaPriceDetails({ model, selectedGroup }: { model: PricingModel; selectedGroup?: string }) {
    const locale = useLocale();
    const m = pickMessages(modelsMessages, locale);
    const en = locale === 'en';
    const tariff = model.portal;
    if (!tariff) return null;
    const tiers = tariff.tiers.filter(
        (tier) =>
            Object.hasOwn(tariff.pricesByTier, tier.key) &&
            (!selectedGroup || selectedGroup === 'all' || selectedGroup === tier.key),
    );
    const summaryTier = plazaQuote(model, selectedGroup)?.tier;
    const breakdown = summaryTier ? tariff.breakdownByTier?.[summaryTier.key] : undefined;
    const base = breakdown?.base;
    const baseDetails = base?.billing_details;
    return (
        <div className="flex min-w-0 flex-col gap-4 [&_.text-navy]:text-foreground [&_.text-muted-ink]:text-muted-foreground [&_.bg-paper-muted]:bg-muted">
            <section className="flex flex-col gap-3" aria-label={m.prices.groupPricing}>
                <h2 className="m-0 flex items-center gap-2 text-base font-semibold text-slate-900">
                    <Layers className="size-4.5 text-blue-600" aria-hidden />
                    {m.prices.groupPricing}
                    {tiers.length > 1 && (
                        <span className="rounded-md bg-slate-200/70 px-1.5 py-0.5 text-xs font-medium text-slate-600 tabular-nums">
                            {tiers.length}
                        </span>
                    )}
                </h2>
                {tiers.length === 0 && <p className="text-muted-foreground text-sm">{m.prices.noTierQuote}</p>}
                <div className="grid min-w-0 grid-cols-1 gap-3 @2xl/details:grid-cols-2">
                    {tiers.map((tier) => {
                        const price = tariff.pricesByTier[tier.key];
                        const groupBreakdown = tariff.breakdownByTier?.[tier.key];
                        // Compare only with the verified base shown in this detail view.
                        const sameBase =
                            !!base && !!groupBreakdown && JSON.stringify(base) === JSON.stringify(groupBreakdown.base);
                        const details = price?.billing_details;
                        const current = summaryTier?.key === tier.key;
                        const fullWidth = tiers.length === 1 || !!details;
                        return (
                            <section
                                key={tier.key}
                                aria-label={m.prices.tierAria(tier.label)}
                                aria-current={current ? 'true' : undefined}
                                className={`plaza-detail-tier flex min-w-0 flex-col overflow-hidden rounded-2xl border bg-white ${fullWidth ? 'col-span-full' : ''}`}
                            >
                                <div className="plaza-tier-heading flex flex-1 flex-wrap content-start items-center justify-between gap-2 px-4 py-3.5 sm:px-5">
                                    <h3 className="m-0 flex min-w-0 flex-wrap items-center gap-2 text-[15px] font-semibold text-slate-900 [overflow-wrap:anywhere]">
                                        {tier.label}
                                        {current && tiers.length > 1 && (
                                            <span className="rounded-md bg-blue-600 px-1.5 py-0.5 text-[11px] font-medium text-white">
                                                {m.prices.currentQuote}
                                            </span>
                                        )}
                                    </h3>
                                    {price && (
                                        <PlazaMultiplierBadge
                                            price={price}
                                            breakdown={sameBase ? groupBreakdown : undefined}
                                            groupMultiplier={tier.multiplier}
                                            billingUnits={tier.billingUnits}
                                            locale={locale}
                                        />
                                    )}
                                    {tier.description && (
                                        <p className="m-0 w-full text-[13px] leading-[1.65] whitespace-pre-line text-slate-600 [overflow-wrap:anywhere]">
                                            {tier.description}
                                        </p>
                                    )}
                                </div>
                                {details?.mode === 'tiered_token' && price?.per_image_cny == null ? (
                                    <>
                                        {price?.customer_pricing && (
                                            <div className="px-3 pt-2">
                                                <PriceProvenanceNote price={price} />
                                            </div>
                                        )}
                                        <TokenPriceTable details={details} m={m} en={en} />
                                        {!price?.customer_pricing && (
                                            <div className="empty:hidden px-3">
                                                <PriceProvenanceNote price={price ?? null} />
                                            </div>
                                        )}
                                        <p className="text-muted-foreground m-0 px-3 py-2 text-xs">
                                            {m.prices.perMillionTokens}
                                        </p>
                                    </>
                                ) : (
                                    <div className="min-w-0 px-4 py-3.5 sm:px-5">
                                        {!price ? (
                                            <p className="text-muted-foreground m-0 text-sm">{m.prices.unpriced}</p>
                                        ) : details && details.mode !== 'tiered_token' ? (
                                            <>
                                                {price.customer_pricing && <PriceProvenanceNote price={price} />}
                                                <div className="text-slate-800 tabular-nums [overflow-wrap:anywhere] [&_p]:py-1 [&_p]:text-sm [&_p]:leading-6 [&_p+p]:border-t [&_p+p]:border-slate-100">
                                                    <CatalogMediaPriceDetails details={details} en={en} />
                                                </div>
                                                {!price.customer_pricing && <PriceProvenanceNote price={price} />}
                                            </>
                                        ) : (
                                            <div className="plaza-detail-rates">
                                                <ModelTierPrices price={price} type={tariff.type} />
                                            </div>
                                        )}
                                    </div>
                                )}
                                {price && tariff.reference && !groupBreakdown?.base && (
                                    <PlazaReference
                                        price={price}
                                        reference={tariff.reference}
                                        image={tariff.type === 'image-gen'}
                                        en={en}
                                        current={current}
                                        dynamic={!!groupBreakdown?.dynamic}
                                    />
                                )}
                            </section>
                        );
                    })}
                </div>
            </section>
            {base && (
                <section className="flex min-w-0 flex-col gap-3" aria-label={m.prices.basePrice}>
                    <h3 className="m-0 flex items-center gap-2 text-sm font-semibold text-slate-700">
                        <Building2 size={16} aria-hidden />
                        {m.prices.basePrice}
                    </h3>
                    {baseDetails?.mode === 'media' ||
                    baseDetails?.mode === 'video_token' ||
                    baseDetails?.mode === 'component_token' ? (
                        <div className="rounded-xl border border-slate-200 bg-white p-3">
                            <CatalogMediaPriceDetails details={baseDetails} en={en} />
                        </div>
                    ) : base.per_image_cny != null ? (
                        <div className="rounded-xl border border-slate-200 bg-white p-3 font-mono font-bold">
                            {`¥${formatTieredPrice(base.per_image_cny)}`}{' '}
                            <span className="text-muted-foreground text-xs font-normal">
                                / {tariff.type === 'image-gen' ? m.prices.perImage : m.prices.perRequest}
                            </span>
                        </div>
                    ) : (
                        <BaseTokenCards price={base} m={m} />
                    )}
                </section>
            )}
            {breakdown?.dynamic && baseDetails?.mode === 'tiered_token' && (
                <section
                    className="flex min-w-0 flex-col gap-4 rounded-2xl border bg-white p-4"
                    aria-label={m.prices.dynamicPricing}
                >
                    <div className="flex items-start gap-2">
                        <span className="bg-warning/15 text-warning inline-grid size-6 shrink-0 place-items-center rounded-full">
                            <Tag size={13} aria-hidden="true" />
                        </span>
                        <div>
                            <h3 className="m-0 text-sm font-semibold">{m.prices.dynamicPricing}</h3>
                            <p className="text-muted-foreground m-0 text-xs">{m.prices.dynamicHint}</p>
                        </div>
                    </div>
                    <h4 className="m-0 text-sm font-semibold">{m.prices.tieredTable}</h4>
                    <TokenPriceTable details={baseDetails} m={m} en={en} />
                    <p className="text-muted-foreground m-0 text-xs">{m.prices.perMillionTokens}</p>
                </section>
            )}
        </div>
    );
}

export function PlazaCachedPrice({
    model,
    selectedGroup,
    tokenUnit = 'M',
}: {
    model: PricingModel;
    selectedGroup?: string;
    tokenUnit?: TokenUnit;
}) {
    const locale = useLocale();
    const m = pickMessages(modelsMessages, locale);
    const quote = plazaQuote(model, selectedGroup);
    const details = quote?.price?.billing_details;
    const rate =
        details?.mode === 'component_token'
            ? details.rates.cache_read
            : (primaryTokenRates(details ?? null)?.cache_read ?? null);
    if (rate == null) return <span className="text-muted-foreground text-xs">—</span>;
    return (
        <div className="space-y-1 text-xs">
            <span className="font-mono tabular-nums">{`¥${formatPlazaTokenAmount(rate, tokenUnit)}`}</span>
            <p className="text-muted-foreground m-0">{m.prices.perToken(tokenUnit === 'K' ? 'K' : 'M')}</p>
            {quote?.summary?.condition && (
                <p className="text-muted-foreground m-0">
                    {locale === 'en' && details?.mode === 'tiered_token'
                        ? tieredPricingConditionLabel(details.tiers[0], true)
                        : translateSummaryLabel(m, quote.summary.condition)}
                </p>
            )}
            {quote?.tier && (
                <p className="m-0">
                    <BillingGroupLabel name={quote.tier.label} />
                </p>
            )}
        </div>
    );
}
