import { retirementTenantScope } from '@/lib/admin/channel-group-retirement-scope';
import type { Prisma } from '@prisma/client';
import { assertPricingCatalogWritable, PricingPublishError } from '@/lib/admin/pricing-publish-lock';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { tenantScope } from '@/lib/admin/tenant-scope';
import { mirrorsNewApiGroups, mirroredGroupMessage } from '@/lib/channel-group-source';
import { SELECTABLE_CHANNEL_GROUP_BILLING_UNITS } from '@/lib/channel-group-billing-unit';

export const runtime = 'nodejs';

async function enabledModelReferences(tenantId: string | null, tier: string, db: Prisma.TransactionClient) {
    const models = await db.catalogModel.findMany({
        where: { tenant_id: tenantId, enabled: true },
        select: { id: true, slug: true, upstream_map: true },
    });
    return models.flatMap((model) => {
        const map = model.upstream_map as Record<string, { channel_id?: unknown }>;
        const channelId = map?.[tier]?.channel_id;
        return typeof channelId === 'number' ? [{ id: model.id, slug: model.slug, channel_id: channelId }] : [];
    });
}

// key 是档次标识(NewApiToken.tier 引用它),改了会让已建 key 的档次标签悬空 —
// P3 不允许改 key(要换标识就新建一个档次)。其余字段可改。
const updateSchema = z.object({
    display_name: z.string().min(1).max(100).optional(),
    description: z.string().max(500).nullable().optional(),
    newapi_group: z.string().trim().min(1).max(50).optional(),
    tier_level: z.number().int().min(0).optional(),
    enabled: z.boolean().optional(),
    is_default: z.boolean().optional(),
    newapi_channel_ids: z.array(z.number().int().positive()).optional(),
    billing_unit: z.enum(SELECTABLE_CHANNEL_GROUP_BILLING_UNITS).nullable().optional(),
});

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);

    const { id } = await params;
    const group = await prisma.channelGroup.findFirst({ where: { id, ...tenantScope(admin) } });
    if (!group) return NextResponse.json({ error: '渠道分组不存在' }, { status: 404 });
    return NextResponse.json({ group });
}

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);

    const { id } = await params;
    let body: unknown;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
    }
    const parsed = updateSchema.safeParse(body);
    if (!parsed.success) {
        return NextResponse.json(
            { error: 'invalid_input', issues: parsed.error.flatten().fieldErrors },
            { status: 400 },
        );
    }

    try {
        return await prisma.$transaction(async (tx) => {
            await assertPricingCatalogWritable(tx);
            const existing = await tx.channelGroup.findFirst({ where: { id, ...tenantScope(admin) } });
            if (!existing) return NextResponse.json({ error: '渠道分组不存在' }, { status: 404 });
            const mirrored = mirrorsNewApiGroups(existing.tenant_id);
            if (
                mirrored &&
                (!existing.upstream_present ||
                    Object.keys(parsed.data).some((key) => key !== 'is_default' && key !== 'billing_unit'))
            )
                return NextResponse.json(
                    { error: 'newapi_managed_group', message: mirroredGroupMessage },
                    { status: 409 },
                );
            const nextIsDefault = parsed.data.is_default ?? existing.is_default;
            const nextEnabled = parsed.data.enabled ?? existing.enabled;
            const nextBillingUnit = Object.hasOwn(parsed.data, 'billing_unit')
                ? parsed.data.billing_unit
                : existing.billing_unit;
            if (nextIsDefault && !nextEnabled) {
                return NextResponse.json({ error: 'default_tier_must_be_enabled' }, { status: 409 });
            }
            if (nextEnabled && !nextBillingUnit) {
                return NextResponse.json(
                    {
                        error: 'active_tier_requires_billing_unit',
                        message: '请先设置本组统一计费单位，再启用档次。',
                    },
                    { status: 409 },
                );
            }
            if (existing.is_default && existing.enabled && !nextIsDefault) {
                return NextResponse.json(
                    { error: 'active_default_tier_required', message: '请先将另一档次设为默认档' },
                    { status: 409 },
                );
            }
            const nextChannelIds = parsed.data.newapi_channel_ids ?? existing.newapi_channel_ids ?? [];
            if (nextEnabled && nextChannelIds.length === 0 && !existing.upstream_synced_at) {
                return NextResponse.json({ error: 'active_tier_requires_channels' }, { status: 409 });
            }
            if (nextEnabled) {
                const nextNewApiGroup = parsed.data.newapi_group ?? existing.newapi_group;
                const conflicts = await tx.channelGroup.findMany({
                    where: {
                        tenant_id: existing.tenant_id,
                        enabled: true,
                        NOT: { id: existing.id },
                        OR: [{ newapi_group: nextNewApiGroup }, { newapi_channel_ids: { hasSome: nextChannelIds } }],
                    },
                    select: { key: true, newapi_group: true, newapi_channel_ids: true },
                });
                const groupOwner = conflicts.find((group) => group.newapi_group === nextNewApiGroup);
                if (groupOwner) {
                    return NextResponse.json(
                        { error: 'newapi_group_already_assigned', newapi_group: nextNewApiGroup, tier: groupOwner.key },
                        { status: 409 },
                    );
                }
                const overlaps = conflicts.filter((group) =>
                    group.newapi_channel_ids.some((id) => nextChannelIds.includes(id)),
                );
                if (overlaps.length > 0 && !mirrored) {
                    return NextResponse.json(
                        {
                            error: 'channel_already_assigned',
                            conflicts: overlaps.map((group) => ({
                                tier: group.key,
                                channel_ids: group.newapi_channel_ids.filter((id) => nextChannelIds.includes(id)),
                            })),
                        },
                        { status: 409 },
                    );
                }
            }

            if (existing.enabled && (!nextEnabled || parsed.data.newapi_channel_ids !== undefined)) {
                const modelRefs = await enabledModelReferences(existing.tenant_id, existing.key, tx);
                const brokenRefs = nextEnabled
                    ? modelRefs.filter((ref) => !nextChannelIds.includes(ref.channel_id))
                    : modelRefs;
                if (brokenRefs.length > 0) {
                    return NextResponse.json(
                        {
                            error: 'tier_in_use_by_enabled_models',
                            message: '请先下架或改写引用该档次/渠道的模型',
                            models: brokenRefs,
                        },
                        { status: 409 },
                    );
                }
            }

            // 单一默认档不变式:把本档设为默认时,清掉同租户其它默认。
            const group = await (async () => {
                if (parsed.data.is_default === true) {
                    await tx.channelGroup.updateMany({
                        where: { tenant_id: existing.tenant_id, NOT: { id: existing.id } },
                        data: { is_default: false },
                    });
                }
                return tx.channelGroup.update({ where: { id: existing.id }, data: parsed.data });
            })();
            return NextResponse.json({ group });
        });
    } catch (error) {
        if (error instanceof PricingPublishError)
            return NextResponse.json({ error: error.code, message: error.message }, { status: error.status });
        if (error && typeof error === 'object' && 'code' in error && ['P2028', 'P2034'].includes(String(error.code)))
            return NextResponse.json(
                { error: 'catalog_write_busy', message: '目录正在被修改或等待价格发布，请稍后重试。' },
                { status: 409 },
            );
        throw error;
    }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);

    const { id } = await params;
    try {
        return await prisma.$transaction(async (tx) => {
            await assertPricingCatalogWritable(tx);
            const existing = await tx.channelGroup.findFirst({ where: { id, ...tenantScope(admin) } });
            if (!existing) return NextResponse.json({ error: '渠道分组不存在' }, { status: 404 });
            if (mirrorsNewApiGroups(existing.tenant_id))
                return NextResponse.json(
                    { error: 'newapi_managed_group', message: mirroredGroupMessage },
                    { status: 409 },
                );
            if (existing.is_default && existing.enabled) {
                return NextResponse.json(
                    { error: 'active_default_tier_required', message: '请先将另一档次设为默认档' },
                    { status: 409 },
                );
            }

            const modelRefs = await enabledModelReferences(existing.tenant_id, existing.key, tx);
            if (modelRefs.length > 0) {
                return NextResponse.json(
                    {
                        error: 'tier_in_use_by_enabled_models',
                        message: '请先下架或改写引用该档次的模型',
                        models: modelRefs,
                    },
                    { status: 409 },
                );
            }

            const key = await tx.newApiToken.findFirst({
                where: { tier: existing.key, user: retirementTenantScope(existing.tenant_id) },
                select: { id: true },
            });
            if (key) {
                return NextResponse.json(
                    {
                        error: 'retirement_preview_required',
                        message: '该分组仍有关联 Key，请使用“删除分组并撤销所属 Key”预览并确认。',
                    },
                    { status: 409 },
                );
            }

            // Legacy callers may delete an empty tier. Any historical customer
            // key must pass through the durable, verified revocation workflow.
            await tx.channelGroup.delete({ where: { id: existing.id } });
            return NextResponse.json({ success: true });
        });
    } catch (error) {
        if (error instanceof PricingPublishError)
            return NextResponse.json({ error: error.code, message: error.message }, { status: error.status });
        if (error && typeof error === 'object' && 'code' in error && ['P2028', 'P2034'].includes(String(error.code)))
            return NextResponse.json(
                { error: 'catalog_write_busy', message: '目录正在被修改或等待价格发布，请稍后重试。' },
                { status: 409 },
            );
        throw error;
    }
}
