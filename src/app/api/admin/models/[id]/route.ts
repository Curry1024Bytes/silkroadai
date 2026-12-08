import { assertPricingCatalogWritable, PricingPublishError } from '@/lib/admin/pricing-publish-lock';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { tenantScope } from '@/lib/admin/tenant-scope';
import {
    ChannelGroupTopologyError,
    loadChannelGroupTopology,
    topologyErrorPayload,
    type UpstreamMapLike,
} from '@/lib/channel-group-topology';

export const runtime = 'nodejs';

const upstreamMapSchema = z.record(
    z.string().min(1),
    z.object({
        channel_id: z.number().int(),
        upstream_model: z.string().min(1),
    }),
);

const modelDescriptionSchema = z
    .string()
    .max(10_000)
    .nullable()
    .optional()
    .transform((value) => (value === undefined ? undefined : value?.trim() || null));

const updateModelSchema = z.object({
    display_name: z.string().min(1).max(100).optional(),
    vendor: z.string().min(1).max(50).optional(),
    modality: z.enum(['chat', 'image', 'embedding']).optional(),
    context_window: z.number().int().positive().nullable().optional(),
    enabled: z.boolean().optional(),
    archived: z.boolean().optional(),
    sort_order: z.number().int().min(0).optional(),
    upstream_description: modelDescriptionSchema,
    description_override: modelDescriptionSchema,
    upstream_map: upstreamMapSchema.optional(),
    // slug 是客户调用名 + 计费锚点,改了会断历史价归属;P2 不允许改 slug。
});

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);

    const { id } = await params;
    const model = await prisma.catalogModel.findFirst({
        where: { id, ...tenantScope(admin) },
        include: { prices: { orderBy: { effective_from: 'desc' } } },
    });
    if (!model) return NextResponse.json({ error: '模型不存在' }, { status: 404 });
    return NextResponse.json({ model });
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
    const parsed = updateModelSchema.safeParse(body);
    if (!parsed.success) {
        return NextResponse.json(
            { error: 'invalid_input', issues: parsed.error.flatten().fieldErrors },
            { status: 400 },
        );
    }

    try {
        return await prisma.$transaction(async (tx) => {
            await assertPricingCatalogWritable(tx);
            const existing = await tx.catalogModel.findFirst({ where: { id, ...tenantScope(admin) } });
            if (!existing) return NextResponse.json({ error: '模型不存在' }, { status: 404 });
            const pendingTiers = Object.keys(existing.pending_upstream_map ?? {});
            const publishesPendingTier =
                parsed.data.upstream_map && pendingTiers.some((tier) => Object.hasOwn(parsed.data.upstream_map!, tier));
            if (
                publishesPendingTier ||
                (existing.pricing_draft &&
                    (parsed.data.enabled === true ||
                        (parsed.data.upstream_map && Object.keys(parsed.data.upstream_map).length > 0)))
            )
                return NextResponse.json(
                    { error: 'pricing_draft', message: '请先在定价页发布模型价格，系统验证价格后才会自动上架。' },
                    { status: 409 },
                );

            // Only routing changes need topology validation. Archiving or editing
            // display metadata must remain possible when an old channel mapping
            // has become stale.
            if (parsed.data.enabled !== undefined || parsed.data.upstream_map !== undefined) {
                const nextMap = (parsed.data.upstream_map ?? existing.upstream_map) as UpstreamMapLike;
                const nextEnabled = parsed.data.enabled ?? existing.enabled;
                try {
                    const topology = await loadChannelGroupTopology(existing.tenant_id, tx);
                    const issues = topology.validateUpstreamMap(nextMap, { allowEmpty: !nextEnabled });
                    if (issues.length > 0) throw new ChannelGroupTopologyError(topology.tenantId, issues);
                } catch (error) {
                    if (error instanceof ChannelGroupTopologyError) {
                        return NextResponse.json(topologyErrorPayload(error), { status: 409 });
                    }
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
                    throw error;
                }
            }

            const model = await tx.catalogModel.update({
                where: { id: existing.id },
                data: {
                    ...parsed.data,
                    // An explicit enable restores visibility unless this request
                    // deliberately chooses a separate archive state.
                    ...(parsed.data.enabled === true && parsed.data.archived === undefined ? { archived: false } : {}),
                },
            });
            return NextResponse.json({ model });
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
            const existing = await tx.catalogModel.findFirst({ where: { id, ...tenantScope(admin) } });
            if (!existing) return NextResponse.json({ error: '模型不存在' }, { status: 404 });

            const [costRule, price] = await Promise.all([
                tx.pricingCostRule.findFirst({ where: { model_id: existing.id }, select: { id: true } }),
                tx.catalogPrice.findFirst({ where: { model_id: existing.id }, select: { id: true } }),
            ]);
            if (costRule || price) {
                return NextResponse.json(
                    { error: 'model_has_pricing_history', message: '模型已有成本或售价历史，不能删除；请停用模型。' },
                    { status: 409 },
                );
            }

            // new-api 渠道的 model_ratio 不动 (删除 Portal 草稿目录不应改上游计费)。
            await tx.catalogModel.delete({ where: { id: existing.id } });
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
