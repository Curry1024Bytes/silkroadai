import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { prisma } from '@/lib/db';
import { loadCatalogMeta } from '@/lib/models/machine-catalog';
import {
    builtinProfile,
    fitsProfile,
    policySchema,
    type StudioEntry,
    type StudioProfile,
} from '@/lib/toonflow/capabilities';
import { loadStudioEntries } from '@/lib/toonflow/studio-settings';
import { audioRate } from '@/lib/toonflow/media-requests';
import { isSdSpecialPublicModel, sdSpecialSpecs } from '@/lib/sd-special-video';
import { pricedVideoOptions } from '@/lib/toonflow/video-models';

const update = z.strictObject({
    slug: z.string().min(1).max(200),
    revision: z.number().int().nonnegative(),
    policy: policySchema,
    preview: z.boolean(),
});
const reply = (body: unknown, status = 200) =>
    NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const conflict = () => reply({ error: '配置已更新，请刷新后重新检查。' }, 409);

function checkPrices(entry: StudioEntry, profile: StudioProfile, meta: Awaited<ReturnType<typeof loadCatalogMeta>>) {
    const supported = new Set<string>();
    const special = isSdSpecialPublicModel(entry.slug) ? sdSpecialSpecs(entry.slug) : null;
    for (const sku of entry.skus) {
        for (const price of meta.get(sku)?.pricesByTier.values() ?? []) {
            const billing = price.billing_details;
            if (profile.kind === 'audio') {
                if (audioRate(billing) != null) supported.add('按次');
            } else if (profile.kind === 'image') {
                if (
                    billing?.mode === 'component_token' ||
                    (!billing && price.input_cny_per_1m != null && price.output_cny_per_1m != null)
                )
                    supported.add('Token');
                if (billing?.mode === 'media' && billing.unit !== 'cny_per_second')
                    supported.add(billing.unit === 'cny_per_image' ? '按张' : '按次');
                if (!billing && price.per_image_cny != null) supported.add('按张');
            } else {
                const specs = profile.resolutions
                    .filter(
                        (res) =>
                            !special ||
                            special.some(
                                ([size, variant]) =>
                                    size === res &&
                                    sku === variant.withoutVideo[0] &&
                                    variant.withoutVideo[2] >= profile.min &&
                                    variant.withoutVideo[1] <= profile.max,
                            ),
                    )
                    .map((resolution) => ({
                        resolution,
                        ratios: profile.ratios,
                        min_seconds: profile.min,
                        max_seconds: profile.max,
                    }));
                for (const option of pricedVideoOptions(entry.slug, { specs, group: '', profile }, billing))
                    supported.add(option.resolution);
            }
        }
    }
    return [...supported];
}
export async function GET(request: NextRequest) {
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);
    const [entries, meta] = await Promise.all([loadStudioEntries(), loadCatalogMeta()]);
    return reply({
        entries: [...entries.values()]
            .filter((entry) => entry.suggested || entry.profile || entry.revision)
            .map((entry) => ({ ...entry, priced: entry.profile ? checkPrices(entry, entry.profile, meta) : [] })),
    });
}
export async function PUT(request: NextRequest) {
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);
    const result = update.safeParse(await request.json().catch(() => null));
    if (!result.success) return reply({ error: '请核对选项、时长范围和模板前缀。' }, 400);
    const { slug, revision, policy, preview } = result.data;
    const entries = await loadStudioEntries();
    const entry = entries.get(slug);
    if (!entry || !entry.suggested) return reply({ error: '未找到可配置的媒体模型。' }, 404);
    if (revision !== entry.revision) return conflict();
    if (!entry.enabled && preview && policy.mode !== 'off')
        return reply({ error: '请先上架模型并核对分组定价。' }, 400);
    const profile = policy.mode === 'custom' ? policy.profile : entry.automatic;
    let priced: string[] = [];
    if (policy.mode !== 'off' && profile) {
        if (entry.suggested !== profile.kind || !fitsProfile(profile, builtinProfile(slug)))
            return reply({ error: '所选协议或参数超出该型号支持的范围。' }, 400);
        if (policy.mode === 'custom' && policy.prefix) {
            const prefix = policy.prefix;
            if (!slug.startsWith(prefix)) return reply({ error: '前缀必须匹配当前型号，并以 -、. 或 _ 结尾。' }, 400);
            if (
                [...entries.values()].some(
                    (e) =>
                        e.slug !== slug &&
                        e.policy.mode === 'custom' &&
                        e.policy.prefix &&
                        e.groups.some((group) => entry.groups.includes(group)) &&
                        (prefix.startsWith(e.policy.prefix) || e.policy.prefix.startsWith(prefix)),
                )
            )
                return reply({ error: '同组已有重叠的模板前缀，请缩小匹配范围。' }, 409);
        }
        priced = checkPrices(entry, profile, await loadCatalogMeta());
        if (policy.mode === 'custom' && entry.enabled && !priced.length)
            return reply({ error: '找不到匹配所选协议的有效价格，请先核对分组和定价。' }, 400);
    }
    if (preview) return reply({ priced });
    // Keep the previous custom parameters available when the model is re-enabled.
    const stored =
        policy.mode === 'off' && entry.policy.mode !== 'auto' ? { ...entry.policy, mode: 'off' as const } : policy;
    const saved =
        revision === 0
            ? await prisma.studioModelSetting.createMany({ data: [{ slug, policy: stored }], skipDuplicates: true })
            : await prisma.studioModelSetting.updateMany({
                  where: { slug, revision },
                  data: { policy: stored, revision: { increment: 1 } },
              });
    if (!saved.count) return conflict();
    return reply({ revision: revision + 1, priced });
}
