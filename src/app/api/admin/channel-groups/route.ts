import { assertPricingCatalogWritable, PricingPublishError } from '@/lib/admin/pricing-publish-lock';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { tenantScope, tenantForInsert } from '@/lib/admin/tenant-scope';
import { generateChannelGroupKey } from '@/lib/channel-group-key';
import { mirrorsNewApiGroups, mirroredGroupMessage } from '@/lib/channel-group-source';
import { SELECTABLE_CHANNEL_GROUP_BILLING_UNITS } from '@/lib/channel-group-billing-unit';
import { categorizeByType } from '@/lib/models/categorize';
import { countPlazaModelTypes, type PlazaModelTypeFilter } from '@/lib/models/plaza-type-filter';

export const runtime = 'nodejs';

const createSchema = z.object({
    key: z.preprocess(
        (value) => (typeof value === 'string' && !value.trim() ? undefined : value),
        z
            .string()
            .trim()
            .max(50, '最多 50 个字符')
            .regex(/^[a-z0-9-]+$/, '只能使用小写字母、数字和连字符；也可以留空自动生成')
            .optional(),
    ),
    display_name: z.string().trim().min(1, '请填写显示名').max(100, '最多 100 个字符'),
    description: z.string().max(500).nullable().optional(),
    newapi_group: z.string().trim().min(1, '请填写 new-api 分组名').max(50, '最多 50 个字符'),
    tier_level: z.number().int().min(0).optional().default(0),
    enabled: z.boolean().optional().default(false),
    is_default: z.boolean().optional().default(false),
    newapi_channel_ids: z.array(z.number().int().positive()).optional().default([]),
    billing_unit: z.enum(SELECTABLE_CHANNEL_GROUP_BILLING_UNITS).nullable().optional().default(null),
});

export async function GET(request: NextRequest) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);

    const mirror = mirrorsNewApiGroups(tenantForInsert(admin));
    if (mirror) {
        try {
            const { mirrorChannelGroups } = await import('@/lib/channel-group-mirror');
            await mirrorChannelGroups(true);
        } catch {
            return NextResponse.json(
                {
                    error: 'group_sync_unavailable',
                    message: '无法完整读取 new-api 分组，请稍后刷新；本次未使用不完整数据覆盖分组。',
                },
                { status: 502 },
            );
        }
    }
    const [groups, models] = await Promise.all([
        prisma.channelGroup.findMany({
            where: {
                ...tenantScope(admin),
                ...(mirror ? { tenant_id: tenantForInsert(admin), upstream_present: true } : {}),
            },
            orderBy: [{ tier_level: 'asc' }, { created_at: 'asc' }],
        }),
        prisma.catalogModel.findMany({
            where: { ...tenantScope(admin), enabled: true, archived: false },
            select: { slug: true, upstream_map: true },
        }),
    ]);
    const typesByGroup = new Map<string, ReturnType<typeof categorizeByType>[]>();
    for (const model of models) {
        const mapping = model.upstream_map;
        if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) continue;
        const type = categorizeByType(model.slug);
        for (const group of groups) {
            if (Object.prototype.hasOwnProperty.call(mapping, group.key)) {
                const types = typesByGroup.get(group.key) ?? [];
                types.push(type);
                typesByGroup.set(group.key, types);
            }
        }
    }
    const groupsWithModelTypes = groups.map((group) => ({
        ...group,
        model_type_counts: Object.fromEntries(countPlazaModelTypes(typesByGroup.get(group.key) ?? [])) as Partial<
            Record<PlazaModelTypeFilter, number>
        >,
    }));
    return NextResponse.json({ groups: groupsWithModelTypes, source: mirror ? 'newapi' : 'portal' });
}

export async function POST(request: NextRequest) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);
    if (mirrorsNewApiGroups(tenantForInsert(admin)))
        return NextResponse.json({ error: 'newapi_managed_group', message: mirroredGroupMessage }, { status: 409 });

    let body: unknown;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
    }
    const parsed = createSchema.safeParse(body);
    if (!parsed.success) {
        return NextResponse.json(
            { error: 'invalid_input', issues: parsed.error.flatten().fieldErrors },
            { status: 400 },
        );
    }
    const data = parsed.data;
    const tenant_id = tenantForInsert(admin);
    if (data.is_default && !data.enabled) {
        return NextResponse.json({ error: 'default_tier_must_be_enabled' }, { status: 400 });
    }
    if (data.enabled && data.newapi_channel_ids.length === 0) {
        return NextResponse.json({ error: 'active_tier_requires_channels' }, { status: 400 });
    }
    if (data.enabled && !data.billing_unit) {
        return NextResponse.json({ error: 'active_tier_requires_billing_unit' }, { status: 400 });
    }

    // Retry generated-key uniqueness conflicts without letting a pending price publication interleave.
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            return await prisma.$transaction(async (tx) => {
                await assertPricingCatalogWritable(tx);
                if (data.key) {
                    const dup = await tx.channelGroup.findFirst({ where: { tenant_id, key: data.key } });
                    if (dup) {
                        return NextResponse.json({ error: `档次 key "${data.key}" 已存在` }, { status: 409 });
                    }
                }
                if (data.enabled) {
                    const conflicts = await tx.channelGroup.findMany({
                        where: {
                            tenant_id,
                            enabled: true,
                            OR: [
                                { newapi_group: data.newapi_group },
                                { newapi_channel_ids: { hasSome: data.newapi_channel_ids } },
                            ],
                        },
                        select: { key: true, newapi_group: true, newapi_channel_ids: true },
                    });
                    const groupOwner = conflicts.find((group) => group.newapi_group === data.newapi_group);
                    if (groupOwner) {
                        return NextResponse.json(
                            {
                                error: 'newapi_group_already_assigned',
                                newapi_group: data.newapi_group,
                                tier: groupOwner.key,
                            },
                            { status: 409 },
                        );
                    }
                    const overlaps = conflicts.filter((group) =>
                        group.newapi_channel_ids.some((id) => data.newapi_channel_ids.includes(id)),
                    );
                    if (overlaps.length > 0) {
                        return NextResponse.json(
                            {
                                error: 'channel_already_assigned',
                                conflicts: overlaps.map((group) => ({
                                    tier: group.key,
                                    channel_ids: group.newapi_channel_ids.filter((id) =>
                                        data.newapi_channel_ids.includes(id),
                                    ),
                                })),
                            },
                            { status: 409 },
                        );
                    }
                }

                let key = data.key;
                if (!key) {
                    const rows = await tx.channelGroup.findMany({ where: { tenant_id }, select: { key: true } });
                    key = generateChannelGroupKey(
                        data.newapi_group,
                        rows.map((row) => row.key),
                    );
                }
                if (data.is_default) {
                    await tx.channelGroup.updateMany({ where: { tenant_id }, data: { is_default: false } });
                }
                const group = await tx.channelGroup.create({ data: { tenant_id, ...data, key } });
                return NextResponse.json({ group }, { status: 201 });
            });
        } catch (error) {
            if (error instanceof PricingPublishError)
                return NextResponse.json({ error: error.code, message: error.message }, { status: error.status });
            if (
                error &&
                typeof error === 'object' &&
                'code' in error &&
                ['P2028', 'P2034'].includes(String(error.code))
            )
                return NextResponse.json(
                    { error: 'catalog_write_busy', message: '目录正在被修改或等待价格发布，请稍后重试。' },
                    { status: 409 },
                );
            if (!isKeyConflict(error)) throw error;
            if (data.key) return NextResponse.json({ error: `档次 key "${data.key}" 已存在` }, { status: 409 });
        }
    }
    return NextResponse.json({ error: 'tier_key_conflict' }, { status: 409 });
}

function isKeyConflict(error: unknown): boolean {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'P2002') return false;
    if (!('meta' in error) || !error.meta || typeof error.meta !== 'object' || !('target' in error.meta)) return false;
    const target = error.meta.target;
    return Array.isArray(target)
        ? target.includes('key')
        : typeof target === 'string' && target === 'channel_groups_tenant_id_key_key';
}
