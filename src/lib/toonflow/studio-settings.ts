import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { HIDDEN_MODELS } from '@/lib/models/categorize';
import { isSdSpecialLegacyModel, isSdSpecialPublicModel } from '@/lib/sd-special-video';
import {
    builtinProfile,
    fitsProfile,
    policySchema,
    publicStudioId,
    suggestedKind,
    type StudioEntry,
    type StudioProfile,
} from './capabilities';

interface CatalogRow {
    slug: string;
    enabled: boolean;
    pricing_draft: boolean;
    upstream_map: unknown;
    modality: string;
}
interface Setting {
    slug: string;
    revision: number;
    policy: unknown;
}

function preserveIntrinsicCapabilities(profile: StudioProfile, automatic: StudioProfile | null): StudioProfile {
    if (
        profile.kind !== 'video' ||
        automatic?.kind !== 'video' ||
        automatic.audio === undefined ||
        profile.audio !== undefined
    )
        return profile;
    return { ...profile, audio: automatic.audio };
}

export function buildStudioEntries(rows: CatalogRow[], settings: Setting[]) {
    const policies = new Map(settings.map((row) => [row.slug, row]));
    const entries = new Map<string, StudioEntry>();
    for (const row of rows) {
        const slug = publicStudioId(row.slug);
        if (HIDDEN_MODELS.has(slug) || isSdSpecialLegacyModel(slug) || slug.length > 200) continue;
        const setting = policies.get(slug);
        const parsed = policySchema.safeParse(setting?.policy ?? { mode: 'auto' });
        const automatic = builtinProfile(slug);
        const suggested =
            automatic?.kind ??
            suggestedKind(slug) ??
            (row.modality === 'image' || row.modality === 'video' || row.modality === 'audio' ? row.modality : null);
        const entry: StudioEntry = entries.get(slug) ?? {
            slug,
            skus: [],
            groups: [],
            policy: parsed.success ? parsed.data : { mode: 'off' },
            revision: setting?.revision ?? 0,
            automatic,
            profile: null,
            enabled: false,
            suggested,
        };
        entry.skus.push(row.slug);
        if (
            row.enabled &&
            !row.pricing_draft &&
            row.upstream_map &&
            typeof row.upstream_map === 'object' &&
            !Array.isArray(row.upstream_map) &&
            Object.keys(row.upstream_map).length > 0
        ) {
            entry.enabled = true;
            entry.groups = [...new Set([...entry.groups, ...Object.keys(row.upstream_map)])].sort();
        }
        entries.set(slug, entry);
    }
    // Only an explicitly shared template may cover new IDs. Require one unambiguous
    // match across the same set of billing groups. Explicit opt-outs take precedence.
    const templates = [...entries.values()].filter(
        (e) =>
            e.enabled &&
            e.policy.mode === 'custom' &&
            e.policy.prefix &&
            e.slug.startsWith(e.policy.prefix) &&
            e.policy.profile.kind === e.suggested &&
            fitsProfile(e.policy.profile, e.automatic),
    );
    for (const entry of entries.values()) {
        const { policy, slug } = entry;
        if (isSdSpecialPublicModel(slug) && !entry.automatic) continue;
        if (!entry.automatic && entry.suggested && entry.groups.length) {
            const matches = templates.filter(
                (t) =>
                    t.slug !== slug &&
                    t.policy.mode === 'custom' &&
                    t.policy.prefix &&
                    slug.startsWith(t.policy.prefix) &&
                    t.policy.profile.kind === entry.suggested &&
                    JSON.stringify(t.groups) === JSON.stringify(entry.groups),
            );
            if (matches.length === 1 && matches[0].policy.mode === 'custom') {
                entry.automatic = matches[0].policy.profile;
                entry.inherited = matches[0].slug;
            }
        }
        if (policy.mode === 'custom') {
            const profile = preserveIntrinsicCapabilities(policy.profile, entry.automatic);
            if (fitsProfile(profile, builtinProfile(slug)) && entry.suggested === profile.kind) entry.profile = profile;
        } else if (policy.mode === 'auto') entry.profile = entry.automatic;
    }
    return entries;
}

export async function loadStudioEntries() {
    const [rows, settings] = await Promise.all([
        prisma.catalogModel.findMany({
            where: { tenant_id: PLATFORM_TENANT_ID },
            select: { slug: true, enabled: true, pricing_draft: true, upstream_map: true, modality: true },
        }),
        prisma.studioModelSetting.findMany(),
    ]);
    return buildStudioEntries(rows, settings);
}

export async function loadStudioProfiles() {
    const profiles = new Map<string, StudioProfile | null>();
    for (const entry of (await loadStudioEntries()).values()) {
        // Keep disabled media IDs out of the text fallback, even for opaque model names.
        if (entry.suggested) profiles.set(entry.slug, entry.enabled ? entry.profile : null);
    }
    return profiles;
}
