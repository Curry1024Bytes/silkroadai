import 'server-only';
import { PLATFORM_MONEY } from '@/lib/format/platform-money';
import { loadProbeStats } from '@/lib/model-probes/public';
import { publicEditions } from '@/lib/price-library/store';
import { saleCells } from '@/lib/price-library/specs';
import type {
    Modality,
    ModelCapability,
    PricingData,
    PricingModel,
    PricingVendor,
} from '@newapi/features/pricing/types';
import type { BrowserCatalog, BrowserTier } from './catalog-browser-types';
import { displayMultiplier, summarizeTariffs, tariffUnits } from './tariff-display';
import type { PartnerPriceDisplay } from '@/lib/partner/display-pricing';
import { loadBrowserCatalog } from './catalog-browser';
import { classifyModels, TYPE_BADGE } from './categorize';
import type { PlazaViewer } from './plaza-types';
import { isAigasSeedanceCallModel } from '@/lib/aigas-seedance-call';
import { isSdSpecialPublicModel, sdSpecialSpecs, sdSpecialZone } from '@/lib/sd-special-video';

function record(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}
function text(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, 4000) : undefined;
}

function modelDescription(...values: (string | undefined)[]): string | undefined {
    return values.find((value) => value?.trim());
}

const ENDPOINT_TYPES = new Set([
    'openai',
    'openai-response',
    'anthropic',
    'gemini',
    'jina-rerank',
    'image-generation',
    'embeddings',
    'openai-video',
]);
const MODALITIES = new Set<Modality>(['text', 'image', 'audio', 'video', 'file']);
const CAPABILITIES = new Set<ModelCapability>([
    'function_calling',
    'streaming',
    'vision',
    'json_mode',
    'structured_output',
    'reasoning',
    'tools',
    'system_prompt',
    'web_search',
    'code_interpreter',
    'caching',
    'embeddings',
]);
const SD_ZONE_LABELS = { activity: '活动区', official: '官方版', special: '限时特价' };
const WAN_OFFICIAL_SKU = /^wan3\.0-(?:480p|720p|1080p)(?:-prime)?-官方版$/;

/** Metadata is optional. A failure never substitutes a different pricing source. */
async function readMetadata(viewer: PlazaViewer | null): Promise<unknown> {
    try {
        const response = await fetch(new URL('/api/pricing', process.env.NEWAPI_BASE_URL || 'http://localhost:3000'), {
            headers: {
                Accept: 'application/json',
                ...(viewer?.newapi_access_token && viewer.newapi_user_id != null
                    ? { Authorization: viewer.newapi_access_token, 'New-Api-User': String(viewer.newapi_user_id) }
                    : {}),
            },
            signal: AbortSignal.timeout(2500),
            cache: 'no-store',
        });
        if (!response.ok) return null;
        return await response.json();
    } catch {
        return null;
    }
}

/** Allowlist descriptive metadata; upstream models, groups, ratios and expressions cannot create catalog entries. */
export function adaptPlazaCatalog(catalog: BrowserCatalog, rawMetadata: unknown): PricingData {
    const payload = record(rawMetadata);
    const metadata = payload?.success === true && Array.isArray(payload.data) ? payload.data : [];
    const byName = new Map<string, Record<string, unknown>>();
    for (const item of metadata) {
        const model = record(item);
        if (model && typeof model.model_name === 'string') byName.set(model.model_name, model);
    }
    const upstreamVendors = new Map<number, Record<string, unknown>>();
    if (payload?.success === true && Array.isArray(payload.vendors)) {
        for (const item of payload.vendors) {
            const vendor = record(item);
            if (vendor && typeof vendor.id === 'number') upstreamVendors.set(vendor.id, vendor);
        }
    }
    const rawEndpoints = payload?.success === true ? (record(payload.supported_endpoint) ?? {}) : {};
    const endpoints: PricingData['supported_endpoint'] = {};
    for (const [key, value] of Object.entries(rawEndpoints)) {
        const endpoint = record(value);
        const path = text(endpoint?.path);
        if (
            ENDPOINT_TYPES.has(key) &&
            path &&
            /^\/(?:v1|v1beta)\/[A-Za-z0-9_./:{}-]+$/.test(path) &&
            !path.split('/').some((segment) => segment === '.' || segment === '..')
        ) {
            endpoints[key] = { path, method: 'POST' };
        }
    }
    const vendors: PricingVendor[] = [];
    const vendorIds = new Map<string, number>();
    const entries = new Map(
        classifyModels(catalog.models.map((model) => model.slug)).entries.map((entry) => [entry.shortName, entry]),
    );
    const data: PricingModel[] = catalog.models.flatMap((model, index) => {
        const entry = entries.get(model.slug);
        if (!entry) return [];
        const meta = byName.get(model.slug);
        const upstreamVendor = typeof meta?.vendor_id === 'number' ? upstreamVendors.get(meta.vendor_id) : undefined;
        const vendorName = text(upstreamVendor?.name) ?? entry.vendor;
        let vendorId = vendorIds.get(vendorName);
        if (vendorId === undefined) {
            vendorId = vendors.length + 1;
            vendorIds.set(vendorName, vendorId);
            vendors.push({
                id: vendorId,
                name: vendorName,
                icon: text(upstreamVendor?.icon),
                description: text(upstreamVendor?.description),
            });
        }
        const zone = sdSpecialZone(model.slug);
        const perCall = isAigasSeedanceCallModel(model.slug);
        const wanOfficial = WAN_OFFICIAL_SKU.test(model.slug);
        const directVideo = wanOfficial || perCall;
        const example = isSdSpecialPublicModel(model.slug)
            ? sdSpecialSpecs(model.slug).find(([resolution]) =>
                  Object.values(model.pricesByTier).some((price) => {
                      const details = price?.billing_details;
                      return details?.mode === 'media' && details.resolution_prices[resolution] != null;
                  }),
              )
            : undefined;
        if (directVideo) endpoints['openai-video'] = { path: '/v1/videos', method: 'POST' };
        else if (zone) endpoints['openai-video'] ??= { path: '/v1/videos', method: 'POST' };
        const endpointTypes =
            zone || directVideo
                ? ['openai-video']
                : Array.isArray(meta?.supported_endpoint_types)
                  ? meta.supported_endpoint_types.filter(
                        (value): value is string => typeof value === 'string' && Object.hasOwn(endpoints, value),
                    )
                  : [];
        const tiers = catalog.tiers.flatMap(({ key, label, isDefault, description, multiplier }): BrowserTier[] => {
            if (!Object.hasOwn(model.pricesByTier, key)) return [];
            const tier: BrowserTier = { key, label, isDefault, ...(description && { description }) };
            const price = model.pricesByTier[key];
            if (!price) return [tier];
            // Presence of this map, even empty, marks partner-final quotes; never inherit platform ratios.
            const ratio = model.multipliersByTier !== undefined ? model.multipliersByTier[key] : multiplier;
            if (displayMultiplier(ratio)) tier.multiplier = ratio;
            tier.billingUnits = tariffUnits(price);
            return [tier];
        });
        const result: PricingModel = {
            id: index + 1,
            model_name: model.slug,
            vendor_id: vendorId,
            vendor_name: vendorName,
            vendor_icon: text(upstreamVendor?.icon),
            description: modelDescription(
                model.description,
                model.descriptionOverride,
                model.upstreamDescription,
                text(meta?.description),
            ),
            icon: text(meta?.icon),
            tags: [TYPE_BADGE[entry.type], zone && SD_ZONE_LABELS[zone], text(meta?.tags)].filter(Boolean).join(','),
            enable_groups: Object.keys(model.pricesByTier),
            supported_endpoint_types: endpointTypes,
            portal: {
                type: entry.type,
                tiers,
                pricesByTier: model.pricesByTier,
                ...(model.breakdownByTier ? { breakdownByTier: model.breakdownByTier } : {}),
                ...(perCall && {
                    sdVideoRequest:
                        model.slug === 'sd-2.0-720-900'
                            ? {
                                  resolution: '720p',
                                  duration: 15,
                                  images: ['https://example.com/your-reference-image.jpg'],
                              }
                            : {
                                  resolution: model.slug === 'sd-2.5-480-fixed' ? '480p' : '720p',
                                  duration: 4,
                              },
                }),
                ...(zone
                    ? {
                          sdVideoRequest: example
                              ? { resolution: example[0], duration: example[1].withoutVideo[1] }
                              : null,
                      }
                    : {}),
            },
        };
        // These values come from actual model metadata, never seeded capability guesses.
        for (const key of ['context_length', 'max_output_tokens'] as const) {
            const value = meta?.[key];
            if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) result[key] = value;
        }
        for (const key of ['knowledge_cutoff', 'release_date', 'parameter_count'] as const) {
            const value = text(meta?.[key]);
            if (value) result[key] = value;
        }
        for (const key of ['input_modalities', 'output_modalities'] as const) {
            const value = meta?.[key];
            if (Array.isArray(value)) result[key] = value.filter((item): item is Modality => MODALITIES.has(item));
        }
        if (Array.isArray(meta?.capabilities)) {
            result.capabilities = meta.capabilities.filter((item): item is ModelCapability => CAPABILITIES.has(item));
        }
        return [result];
    });
    return {
        success: true,
        data,
        vendors,
        group_ratio: {},
        usable_group: Object.fromEntries(catalog.tiers.map((tier) => [tier.key, { desc: tier.label }])),
        supported_endpoint: endpoints,
        auto_groups: [],
        portal_tiers: summarizeTariffs(
            catalog.tiers,
            data.flatMap((model) => model.portal?.tiers ?? []),
        ),
    };
}

export async function loadPlazaData(
    viewer: PlazaViewer | null,
    partner: PartnerPriceDisplay | null = null,
): Promise<PricingData> {
    const catalog = await loadBrowserCatalog(viewer?.id, {
        includePriceBreakdown: true,
        useNewApiGroupNames: true,
        partner,
    });
    const [raw, library] = await Promise.all([
        catalog.models.length ? readMetadata(viewer) : null,
        // Only platform-published references are shared. The visible models and sale tiers stay tenant-specific.
        catalog.models.length ? publicEditions(catalog.models.map((m) => m.slug)).catch(() => null) : null,
    ]);
    const data = adaptPlazaCatalog(catalog, raw);
    await loadProbeStats(data.data).catch(() => console.warn('[platform-probes] stats unavailable'));
    if (library)
        for (const model of data.data) {
            const portal = model.portal;
            const content = library.editions.get(model.model_name);
            if (!content || !portal) continue;
            const { metadata, reviewedAt } = content;
            if (!partner) {
                model.context_length ??= metadata.context_length;
                model.max_output_tokens ??= metadata.max_output_tokens;
                model.release_date ??= metadata.release_date;
                if (!model.capabilities?.length) model.capabilities = metadata.capabilities;
                if (!model.input_modalities?.length) model.input_modalities = metadata.input_modalities;
                if (!model.output_modalities?.length) model.output_modalities = metadata.output_modalities;
            }
            const allowed = new Set(
                Object.entries(portal.pricesByTier).flatMap(([key, p]) =>
                    !p || portal.breakdownByTier?.[key]?.base
                        ? []
                        : saleCells(p, portal.type === 'image-gen').map((c) => c.key),
                ),
            );
            const rates = Object.fromEntries(Object.entries(content.rates).filter(([key]) => allowed.has(key)));
            if (Object.keys(rates).length)
                portal.reference = {
                    currency: PLATFORM_MONEY.currency,
                    reviewedAt,
                    rates,
                    sources: Object.fromEntries(Object.keys(rates).map((key) => [key, content.sources[key]])),
                };
        }
    return {
        ...data,
        portal_viewer_key: partner
            ? `${partner.tenantId}:${viewer?.id ?? 'anonymous'}${partner.forOwner ? ':owner' : ''}`
            : (viewer?.id ?? 'anonymous'),
        portal_snapshot: Date.now(),
    };
}
