import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { PLATFORM_TENANT_ID, tenantForInsert } from '@/lib/admin/tenant-scope';
import { PricingPublishError } from '@/lib/admin/pricing-publish-lock';
import {
    applyGlobalModelRetirement,
    GlobalModelRetirementError,
    previewGlobalModelRetirement,
} from '@/lib/admin/global-model-retirement';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

const schema = z.object({ preview_token: z.string().min(1).max(200).optional() }).strict();

export async function POST(request: NextRequest, { params }: Context) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);
    if (tenantForInsert(admin) !== PLATFORM_TENANT_ID)
        return NextResponse.json(
            { error: 'platform_model_required', message: '全局下架仅适用于平台模型。' },
            { status: 403 },
        );

    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success)
        return NextResponse.json({ error: 'invalid_input', message: '下架请求无效，请重新预览。' }, { status: 400 });

    const { id } = await params;
    const apply = request.nextUrl.searchParams.get('dryRun') === 'false';
    if (apply && !parsed.data.preview_token)
        return NextResponse.json(
            { error: 'preview_required', message: '请先查看受影响的渠道，再确认全局下架。' },
            { status: 400 },
        );

    try {
        if (!apply) return NextResponse.json({ dryRun: true, preview: await previewGlobalModelRetirement(id) });
        const result = await applyGlobalModelRetirement(id, parsed.data.preview_token!);
        return NextResponse.json({ dryRun: false, ...result });
    } catch (error) {
        if (error instanceof PricingPublishError)
            return NextResponse.json({ error: error.code, message: error.message }, { status: error.status });
        if (error instanceof GlobalModelRetirementError)
            return NextResponse.json(
                {
                    error: error.code,
                    message: error.message,
                    ...(error.appliedChannelIds.length > 0 && { applied_channel_ids: error.appliedChannelIds }),
                    ...(error.blockers.length > 0 && { blockers: error.blockers }),
                },
                { status: error.status },
            );
        if (
            error &&
            typeof error === 'object' &&
            'code' in error &&
            ['P2025', 'P2028', 'P2034'].includes(String(error.code))
        )
            return NextResponse.json(
                { error: 'preview_stale', message: '模型或渠道配置已变化，请重新预览后确认。' },
                { status: 409 },
            );
        return NextResponse.json(
            { error: 'retirement_unavailable', message: '无法核实全部渠道，未确认全局下架。请检查连接后重新预览。' },
            { status: 502 },
        );
    }
}
