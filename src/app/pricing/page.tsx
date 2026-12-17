import { tenantPageTitle } from '@/lib/tenant/metadata';
/**
 * Public /pricing page — the model price sheet, read live from the catalog
 * (catalog_models / catalog_prices), grouped VENDOR-first like /models.
 *
 * Single source of truth: operators change prices in /admin/pricing (or the
 * catalog import wizard); this page reads the latest effective catalog snapshot
 * (`effective_from ≤ now`, newest per tier). Published prices are verified against
 * new-api runtime and persistence at publication. Later external new-api changes
 * require another verified publication or catalog sync; this page is not a live
 * guarantee against such external changes.
 *
 * Public access (NOT under (authenticated)); the landing page has linked
 * /pricing since W8 (dead until this page). The page is user-aware because a
 * logged-in customer may have a dedicated multiplier, so it must stay fully
 * dynamic and must never reuse one customer's rendered quote for another.
 *
 * Rendering rules:
 *  - only enabled catalog models with ≥1 current price on an ENABLED tier
 *    (ChannelGroup.enabled) — retired tiers vanish without catalog surgery;
 *  - HIDDEN_MODELS (same denylist as /models & chat picker) are skipped —
 *    models slated for removal don't get a public price;
 *  - tier labels show ChannelGroup.newapi_group and display_name, ordered by tier_level.
 */
import Link from 'next/link';
import { Fragment } from 'react';
import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { BillingGroupLabel } from '@/components/admin/BillingGroupLabel';
import { BackButton } from '@/components/BackButton';
import { Logo } from '@/components/brand/Logo';
import { FormError } from '@/components/ui/FormError';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import {
    categorizeByType,
    categorizeByVendor,
    HIDDEN_MODELS,
    VENDOR_META,
    VENDOR_ORDER,
    type VendorName,
} from '@/lib/models/categorize';
import { getOption } from '@/lib/newapi/client';
import { listUserTierMultipliers } from '@/lib/newapi/user-tier-multiplier';
import { getPricingViewer, loadPartnerPriceDisplay, type PartnerPriceDisplay } from '@/lib/partner/display-pricing';
import {
    formatTieredPrice,
    isUniformPricingDetails,
    scalePricingAmount,
    tieredPricingConditionLabel,
} from '@/lib/models/tiered-pricing-details';
import type { TieredPricingDetails } from '@/lib/admin/pricing-publish-types';
import {
    catalogRequestMultiplierLines,
    parseCatalogBillingDetails,
    primaryTokenRates,
    sanitizeCatalogDisplayDetails,
    scaleCatalogBillingDetails,
} from '@/lib/models/catalog-pricing-details';
import CatalogMediaPriceDetails from '@/components/CatalogMediaPriceDetails';
import { LocaleSwitcher } from '@/components/LocaleSwitcher';
import { pickMessages, type Locale } from '@/lib/i18n';
import { getLocale } from '@/lib/i18n/server';
import { pricingMessages, type PricingMessages } from '@/lib/i18n/messages/pricing';
import { loadCustomerOfficialQuotes } from '@/lib/customer-pricing/presentation';
import type { TierPricing } from '@/lib/models/machine-catalog';
import {
    billingLabel,
    displayMultiplier,
    partnerDisplayMultiplier,
    tariffUnits,
    withFixedBillingUnit,
} from '@/lib/models/tariff-display';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export async function generateMetadata() {
    const m = pickMessages(pricingMessages, await getLocale());
    return { title: await tenantPageTitle(m.meta.title), description: m.meta.description };
}

interface PriceCell {
    tierKey: string;
    tierLabel: string;
    tierDescription: string;
    price: TierPricing;
    effectiveMultiplier: number | null;
    special: boolean;
}

function sheetTariff(row: PriceCell, slug: string, en: boolean) {
    const customer = row.price.customer_pricing;
    const ratio = customer?.multiplier ?? row.effectiveMultiplier;
    const label = customer?.condition_overrides
        ? en
            ? 'By condition'
            : '按规格'
        : displayMultiplier(ratio)
          ? `${formatTieredPrice(ratio)}x`
          : '';
    const unit = billingLabel(tariffUnits(row.price, categorizeByType(slug)), en);
    if (!label && !unit) return '—';
    return (
        <span className="inline-flex flex-wrap items-center justify-end gap-1.5">
            {label && <span>{label}</span>}
            {unit && <span className="rounded-md bg-paper-muted px-2 py-1 text-xs text-muted-ink">{unit}</span>}
        </span>
    );
}

function fixedPriceLabel(price: TierPricing, slug: string, en: boolean): string {
    const details = price.billing_details;
    const amount = details?.mode === 'media' ? details.default_price : price.per_image_cny;
    if (amount == null) return '—';
    const [unit] = tariffUnits(price, categorizeByType(slug));
    if (unit === 'second') return `¥${fmtCny(amount)} / ${en ? 'second' : '秒'}`;
    if (unit === 'image') return `¥${fmtCny(amount)} / ${en ? 'image' : '张'}`;
    if (unit === 'call') return `¥${fmtCny(amount)} / ${en ? 'request' : '次'}`;
    return '—';
}

interface ModelBlock {
    slug: string;
    displayName: string;
    rows: PriceCell[];
}

interface VendorBlock {
    vendor: VendorName;
    models: ModelBlock[];
}

/** Preserve full cache-rate precision in structured tiered prices. */
function fmtCny(n: number): string {
    return formatTieredPrice(n);
}

async function getGroupRatioSafe(): Promise<string | null> {
    try {
        return await getOption('GroupRatio');
    } catch (err) {
        console.warn('[pricing] public GroupRatio lookup failed:', err);
        return null;
    }
}

async function loadPricingSheet(
    userId?: string,
    partner?: PartnerPriceDisplay | null,
): Promise<{ vendors: VendorBlock[]; modelCount: number }> {
    // 代理客户的专属价在代理分组里，平台这一套专属倍率/官方价不适用于代理站。
    const officialQuotes =
        userId && !partner ? await loadCustomerOfficialQuotes(userId) : new Map<string, TierPricing>();
    const [models, groups, groupRatioRaw, overrides] = await Promise.all([
        prisma.catalogModel.findMany({
            // 锁平台主体 —— slug 仅在 tenant 内唯一,与 machine-catalog / billing meter 同标准。
            where: { enabled: true, tenant_id: PLATFORM_TENANT_ID },
            include: {
                // 只取已生效的价,降序 → 每 tier 首条 = 现行价(与计费 pickEffectivePrice 同口径)。
                prices: {
                    where: { effective_from: { lte: new Date() } },
                    orderBy: { effective_from: 'desc' },
                },
            },
            orderBy: [{ sort_order: 'asc' }, { slug: 'asc' }],
        }),
        prisma.channelGroup.findMany({
            where: { enabled: true, tenant_id: PLATFORM_TENANT_ID },
            orderBy: [{ tier_level: 'asc' }, { key: 'asc' }],
        }),
        partner ? null : getGroupRatioSafe(),
        // Never silently display public prices as a logged-in customer's dedicated quote on lookup failure.
        userId && !partner ? listUserTierMultipliers(userId) : Promise.resolve([]),
    ]);

    let groupRatios: Record<string, number> = {};
    try {
        const parsed = groupRatioRaw ? JSON.parse(groupRatioRaw) : null;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            groupRatios = Object.fromEntries(
                Object.entries(parsed).filter(
                    ([, value]) => typeof value === 'number' && Number.isFinite(value) && value >= 0,
                ),
            ) as Record<string, number>;
        }
    } catch {
        // Public pricing remains usable when the upstream option is malformed.
    }
    const overridesByGroup = new Map(
        overrides.map((override) => [override.newapi_billing_group, Number(override.multiplier)]),
    );
    const groupByTier = new Map(groups.map((group) => [group.key, group]));

    const tierRank = new Map(groups.map((group, index) => [group.key, index]));

    const byVendor = new Map<VendorName, ModelBlock[]>();
    let modelCount = 0;
    for (const m of models) {
        if (HIDDEN_MODELS.has(m.slug)) continue;
        const upstreamMap =
            m.upstream_map && typeof m.upstream_map === 'object' && !Array.isArray(m.upstream_map)
                ? (m.upstream_map as Record<string, unknown>)
                : {};
        const seen = new Set<string>();
        const rows: PriceCell[] = [];
        if (partner) {
            for (const group of groups) {
                const key = `${m.slug}\u0000${group.key}`;
                const partnerQuote = partner.models.prices.get(key);
                if (!partnerQuote) continue;
                const details = sanitizeCatalogDisplayDetails(m.slug, partnerQuote.billing_details ?? null);
                if (details?.mode === 'video_token' && !details.cells.length) continue;
                const quote = details ? { ...partnerQuote, billing_details: details } : partnerQuote;
                rows.push({
                    tierKey: group.key,
                    tierLabel: group.newapi_group,
                    tierDescription: group.display_name,
                    price: withFixedBillingUnit(quote, group.billing_unit),
                    effectiveMultiplier: partnerDisplayMultiplier(quote, partner.models.ratios.get(key)) ?? null,
                    special: false,
                });
            }
        }
        for (const p of partner ? [] : m.prices) {
            if (seen.has(p.tier)) continue; // 降序首条 = 现行价
            seen.add(p.tier);
            if (!Object.hasOwn(upstreamMap, p.tier)) continue; // 旧价只留审计,不能冒充当前可售档
            const group = groupByTier.get(p.tier);
            if (!group) continue; // 档次已停用 → 不挂公开价
            const billingGroup = group.newapi_group ?? '';
            const publicMultiplier = groupRatios[billingGroup] ?? null;
            const dedicatedMultiplier = overridesByGroup.get(billingGroup);
            let multiplierScale = 1;
            if (dedicatedMultiplier !== undefined) {
                if (
                    publicMultiplier === null ||
                    publicMultiplier <= 0 ||
                    !Number.isFinite(dedicatedMultiplier) ||
                    dedicatedMultiplier < 0
                )
                    throw new Error('Cannot verify dedicated customer price');
                multiplierScale = dedicatedMultiplier / publicMultiplier;
            }
            const publicDetails = parseCatalogBillingDetails(p.billing_details);
            const scaledDetails = publicDetails ? scaleCatalogBillingDetails(publicDetails, multiplierScale) : null;
            const billingDetails = sanitizeCatalogDisplayDetails(m.slug, scaledDetails);
            const tokenRates = primaryTokenRates(billingDetails);
            const personal = officialQuotes.get(`${m.slug}\u0000${p.tier}`);
            const quote: TierPricing = personal ?? {
                input_cny_per_1m:
                    tokenRates?.input ??
                    (p.input_cny_per_1m == null
                        ? null
                        : scalePricingAmount(Number(p.input_cny_per_1m), multiplierScale)),
                output_cny_per_1m:
                    tokenRates?.output ??
                    (p.output_cny_per_1m == null
                        ? null
                        : scalePricingAmount(Number(p.output_cny_per_1m), multiplierScale)),
                per_image_cny:
                    p.per_image_cny == null ? null : scalePricingAmount(Number(p.per_image_cny), multiplierScale),
                ...(billingDetails && { billing_details: billingDetails }),
            };
            if (
                !quote.billing_details &&
                quote.input_cny_per_1m == null &&
                quote.output_cny_per_1m == null &&
                quote.per_image_cny == null
            )
                continue;
            rows.push({
                tierKey: p.tier,
                tierLabel: billingGroup,
                tierDescription: group.display_name,
                price: withFixedBillingUnit(quote, group.billing_unit),
                effectiveMultiplier: dedicatedMultiplier ?? publicMultiplier,
                special: !!personal || (dedicatedMultiplier !== undefined && dedicatedMultiplier !== publicMultiplier),
            });
        }
        if (rows.length === 0) continue; // 无任何可展示价 → 不上表
        rows.sort((a, b) => tierRank.get(a.tierKey)! - tierRank.get(b.tierKey)!);
        const vendor = categorizeByVendor(m.slug);
        if (!byVendor.has(vendor)) byVendor.set(vendor, []);
        byVendor.get(vendor)!.push({ slug: m.slug, displayName: m.display_name, rows });
        modelCount += 1;
    }

    const vendors: VendorBlock[] = VENDOR_ORDER.filter((v) => byVendor.has(v)).map((v) => ({
        vendor: v,
        models: byVendor.get(v)!,
    }));
    return { vendors, modelCount };
}

export default async function PricingPage() {
    // Only this top-level page resolves the locale; the sections below are sync and get `m` as a prop.
    const locale = await getLocale();
    const m = pickMessages(pricingMessages, locale);
    let sheet: Awaited<ReturnType<typeof loadPricingSheet>> | null = null;
    let fetchErr = false;
    try {
        const { user, tenantId, forOwner } = await getPricingViewer(
            new NextRequest('http://internal/pricing', { headers: await headers() }),
        );
        sheet = await loadPricingSheet(user?.id, await loadPartnerPriceDisplay(tenantId, { forOwner }));
    } catch (err) {
        // 与 /models 同哲学:DB 抖动不炸公开页,渲染 chrome + 错误横幅。
        fetchErr = true;
        console.warn('[pricing] loadPricingSheet failed:', err);
    }

    return (
        <main className="min-h-screen bg-paper px-4 py-8">
            <div className="max-w-5xl mx-auto">
                <header className="mb-6 flex flex-col gap-3">
                    <BackButton className="inline-flex items-center gap-1 text-xs text-muted-ink hover:text-brand-accent transition-colors duration-150 ease-brand no-underline w-fit cursor-pointer border-0 bg-transparent p-0">
                        <span aria-hidden="true">←</span>
                        <span>{m.back}</span>
                    </BackButton>
                    <div className="flex items-center gap-3">
                        <Logo variant="primary-flat" size={28} />
                        <p className="m-0 text-xs text-minor-ink">One route. Every model.</p>
                        <LocaleSwitcher className="ml-auto" />
                    </div>
                    <h1 className="m-0 text-3xl font-semibold text-navy">{m.title}</h1>
                    <p className="m-0 text-sm text-muted-ink leading-relaxed max-w-3xl">
                        {m.intro.a}
                        <strong className="text-navy">{m.intro.perToken}</strong>
                        {m.intro.b}
                        <strong className="text-navy">{m.intro.perImage}</strong>
                        {m.intro.c}
                        <Link href="/keys" className="text-navy underline">
                            {m.intro.keysLink}
                        </Link>
                        {m.intro.d}
                        <Link href="/models" className="text-navy underline">
                            {m.intro.modelsLink}
                        </Link>
                        {m.intro.e}
                    </p>
                </header>

                {sheet && sheet.vendors.some((v) => v.models.some((mb) => mb.rows.some((r) => r.special))) && (
                    <p role="status" className="mb-6 text-sm text-brand-accent">
                        {m.specialBanner}
                    </p>
                )}
                {fetchErr || !sheet ? (
                    <FormError severity="banner">{m.loadError}</FormError>
                ) : (
                    <div className="flex flex-col gap-10">
                        {sheet.vendors.map((vb) => (
                            <VendorPriceSection key={vb.vendor} block={vb} m={m} locale={locale} />
                        ))}
                        <p className="m-0 text-xs text-minor-ink leading-relaxed">{m.footer(sheet.modelCount)}</p>
                    </div>
                )}
            </div>
        </main>
    );
}

function VendorPriceSection({ block, m, locale }: { block: VendorBlock; m: PricingMessages; locale: Locale }) {
    const meta = VENDOR_META[block.vendor];
    const en = locale === 'en';
    // zh keeps the catalog's own subtitle (`VENDOR_META[*].zh`); en uses the translated map.
    const subtitle = en ? m.vendor.sub[block.vendor] : meta.zh;
    return (
        <section>
            <header className="flex items-center gap-3 mb-4 pb-3 border-b border-brand-border">
                <span
                    aria-hidden="true"
                    className="flex items-center justify-center w-10 h-10 rounded-xl bg-navy text-paper font-semibold text-lg shrink-0"
                >
                    {meta.initial}
                </span>
                <div className="min-w-0">
                    <h2 className="m-0 text-xl font-semibold text-navy leading-tight">{block.vendor}</h2>
                    {subtitle && <p className="m-0 text-xs text-minor-ink">{subtitle}</p>}
                </div>
                <span className="ml-auto shrink-0 text-xs font-medium text-muted-ink bg-paper-muted border border-brand-border rounded-full px-2.5 py-1">
                    {m.vendor.modelCount(block.models.length)}
                </span>
            </header>

            <div className="overflow-x-auto">
                <table className="w-full border-collapse text-sm">
                    <thead>
                        <tr className="text-left text-xs uppercase tracking-wide text-muted-ink border-b border-brand-border">
                            <th className="py-2 pr-4 font-semibold">{m.table.model}</th>
                            <th className="py-2 pr-4 font-semibold">{m.table.tier}</th>
                            <th className="py-2 pr-4 font-semibold text-right">{m.table.input}</th>
                            <th className="py-2 pr-4 font-semibold text-right">{m.table.output}</th>
                            <th className="py-2 font-semibold text-right">{m.table.image}</th>
                            <th className="py-2 pl-4 font-semibold text-right">{m.table.multiplier}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {block.models.map((mb) =>
                            mb.rows.map((row, i) => (
                                <Fragment key={`${mb.slug}:${row.tierKey}`}>
                                    <tr className="border-b border-brand-border/60">
                                        {i === 0 && (
                                            <td
                                                className="py-2.5 pr-4 align-top"
                                                rowSpan={mb.rows.reduce(
                                                    (total, item) => total + (item.price.billing_details ? 2 : 1),
                                                    0,
                                                )}
                                            >
                                                <div className="font-medium text-navy">{mb.displayName}</div>
                                            </td>
                                        )}
                                        <td className="py-2.5 pr-4 text-muted-ink">
                                            <BillingGroupLabel
                                                name={row.tierLabel}
                                                description={row.tierDescription}
                                                className="text-navy"
                                            />
                                            {row.special && !row.price.customer_pricing && (
                                                <span className="ml-2 text-xs">{m.table.specialBadge}</span>
                                            )}
                                            {row.price.customer_pricing && (
                                                <span className="mt-1 block rounded bg-emerald-50 px-2 py-1 text-xs font-semibold text-emerald-800">
                                                    {row.price.customer_pricing.condition_overrides
                                                        ? en
                                                            ? 'Condition-specific pricing'
                                                            : '规格专属定价'
                                                        : en
                                                          ? `Exclusive multiplier: ${formatTieredPrice(row.price.customer_pricing.multiplier)}x`
                                                          : `专属倍率:${formatTieredPrice(row.price.customer_pricing.multiplier)}x`}
                                                </span>
                                            )}
                                            {row.price.billing_details && (
                                                <span className="block mt-1 text-xs">
                                                    {row.price.billing_details.mode !== 'tiered_token'
                                                        ? m.billingHint.media
                                                        : isUniformPricingDetails(row.price.billing_details)
                                                          ? m.billingHint.uniform
                                                          : m.billingHint.tiered}
                                                </span>
                                            )}
                                        </td>
                                        <td className="py-2.5 pr-4 text-right text-navy tabular-nums">
                                            {row.price.input_cny_per_1m != null
                                                ? `¥${fmtCny(row.price.input_cny_per_1m)}`
                                                : '—'}
                                        </td>
                                        <td className="py-2.5 pr-4 text-right text-navy tabular-nums">
                                            {row.price.output_cny_per_1m != null
                                                ? `¥${fmtCny(row.price.output_cny_per_1m)}`
                                                : '—'}
                                        </td>
                                        <td className="py-2.5 text-right text-navy tabular-nums">
                                            {fixedPriceLabel(row.price, mb.slug, en)}
                                        </td>
                                        <td className="py-2.5 pl-4 text-right text-navy tabular-nums">
                                            {sheetTariff(row, mb.slug, en)}
                                        </td>
                                    </tr>
                                    {row.price.billing_details && (
                                        <tr className="border-b border-brand-border/60">
                                            <td colSpan={5} className="py-3 text-muted-ink">
                                                {row.price.billing_details.mode !== 'tiered_token' ? (
                                                    <CatalogMediaPriceDetails
                                                        details={row.price.billing_details}
                                                        en={en}
                                                    />
                                                ) : (
                                                    <TieredPriceTable
                                                        details={row.price.billing_details}
                                                        tierLabel={row.tierLabel}
                                                        t={m.tiered}
                                                        en={en}
                                                    />
                                                )}
                                            </td>
                                        </tr>
                                    )}
                                </Fragment>
                            )),
                        )}
                    </tbody>
                </table>
            </div>
        </section>
    );
}

function TieredPriceTable({
    details,
    tierLabel,
    t,
    en,
}: {
    details: TieredPricingDetails;
    tierLabel: string;
    t: PricingMessages['tiered'];
    en: boolean;
}) {
    const uniform = isUniformPricingDetails(details);
    const hasWrite = details.tiers.some(
        (tier) =>
            tier.rates.cache_write !== null || tier.rates.cache_write_1h !== null || tier.rates.cache_write_12h != null,
    );
    const hasAudioInput = details.tiers.some((tier) => tier.rates.audio_input != null);
    return (
        <div className="rounded-xl border border-brand-border bg-paper-muted p-3">
            <p className="m-0 mb-2 text-xs">{uniform ? t.introUniform : t.introTiered}</p>
            {catalogRequestMultiplierLines(details, en).map((line) => (
                <p key={line} className="m-0 mb-2 text-xs text-amber-700">
                    {line}
                </p>
            ))}
            <table className="w-full text-xs" aria-label={t.aria(tierLabel, uniform)}>
                <thead>
                    <tr className="text-left">
                        <th className="py-2 pr-3">{t.condition}</th>
                        <th className="py-2 pr-3 text-right">{t.input}</th>
                        <th className="py-2 pr-3 text-right">{t.output}</th>
                        <th className="py-2 text-right">{t.cacheRead}</th>
                        {hasAudioInput && <th className="py-2 pl-3 text-right">{t.audioInput}</th>}
                        {hasWrite && (
                            <>
                                <th className="py-2 pl-3 text-right">{t.cacheWrite}</th>
                                <th className="py-2 pl-3 text-right">{t.cacheWrite1h}</th>
                                <th className="py-2 pl-3 text-right">{t.cacheWrite12h}</th>
                            </>
                        )}
                    </tr>
                </thead>
                <tbody>
                    {details.tiers.map((tier) => (
                        <tr key={tier.name} className="border-t border-brand-border/60">
                            <td className="py-2 pr-3">{tieredPricingConditionLabel(tier, en)}</td>
                            <td className="py-2 pr-3 text-right tabular-nums">¥{fmtCny(tier.rates.input)}</td>
                            <td className="py-2 pr-3 text-right tabular-nums">¥{fmtCny(tier.rates.output)}</td>
                            <td className="py-2 text-right tabular-nums">
                                {tier.rates.cache_read === null ? t.notListed : `¥${fmtCny(tier.rates.cache_read)}`}
                            </td>
                            {hasAudioInput && (
                                <td className="py-2 pl-3 text-right tabular-nums">
                                    {tier.rates.audio_input == null
                                        ? t.notListed
                                        : `¥${fmtCny(tier.rates.audio_input)}`}
                                </td>
                            )}
                            {hasWrite && (
                                <>
                                    <td className="py-2 pl-3 text-right tabular-nums">
                                        {tier.rates.cache_write === null
                                            ? t.notListed
                                            : `¥${fmtCny(tier.rates.cache_write)}`}
                                    </td>
                                    <td className="py-2 pl-3 text-right tabular-nums">
                                        {tier.rates.cache_write_1h === null
                                            ? t.notListed
                                            : `¥${fmtCny(tier.rates.cache_write_1h)}`}
                                    </td>
                                    <td className="py-2 pl-3 text-right tabular-nums">
                                        {tier.rates.cache_write_12h == null
                                            ? t.notListed
                                            : `¥${fmtCny(tier.rates.cache_write_12h)}`}
                                    </td>
                                </>
                            )}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}
