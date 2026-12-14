import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { tenantForInsert, PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { mirrorsNewApiGroups } from '@/lib/channel-group-source';
import { previewEmptyGroup, submitEmptyGroup } from '@/lib/admin/empty-group-job';
import { retirementErrorResponse } from '@/lib/admin/channel-group-retirement-response';
export const runtime = 'nodejs';
const choice = z
    .object({
        mode: z.enum(['revoke', 'migrate']),
        targetId: z.string().uuid().nullable(),
        accountId: z.string().uuid().nullable(),
    })
    .strict();
const body = z.discriminatedUnion('action', [
    z.object({ action: z.literal('preview'), choice }).strict(),
    z
        .object({
            action: z.literal('apply'),
            choice,
            previewToken: z.string().min(1).max(4096),
            confirmName: z.string().min(1).max(200),
            confirmAccounts: z.boolean(),
        })
        .strict(),
]);
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const admin = await resolveAdmin(req, 'superadmin');
    if (!admin || tenantForInsert(admin) !== PLATFORM_TENANT_ID || !mirrorsNewApiGroups())
        return NextResponse.json({ error: 'unauthorized' }, { status: 403 });
    if (
        req.headers.get('content-type')?.split(';')[0] !== 'application/json' ||
        req.headers.get('sec-fetch-site') === 'cross-site'
    )
        return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
    const parsed = body.safeParse(await req.json().catch(() => null));
    const { id } = await params;
    if (!parsed.success || !z.string().uuid().safeParse(id).success)
        return NextResponse.json({ error: 'invalid_input', message: '请重新核对分组名称和选项。' }, { status: 400 });
    const input = parsed.data;
    try {
        const headers = { 'Cache-Control': 'private, no-store' };
        if (input.action === 'preview')
            return NextResponse.json({ preview: await previewEmptyGroup(id, input.choice, admin) }, { headers });
        const jobId = await submitEmptyGroup(
            id,
            input.choice,
            admin,
            input.previewToken,
            input.confirmName,
            input.confirmAccounts,
        );
        return NextResponse.json({ jobId }, { status: 202, headers });
    } catch (error) {
        return retirementErrorResponse(error);
    }
}
