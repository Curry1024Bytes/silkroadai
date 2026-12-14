import { NextRequest, NextResponse } from 'next/server';
import { resolveAdmin } from '@/lib/admin/auth';
import { PLATFORM_TENANT_ID, tenantForInsert } from '@/lib/admin/tenant-scope';
import { command } from '@/lib/price-library/schema';
import { execute, overview, history, ReviewError } from '@/lib/price-library/store';

export const runtime = 'nodejs';
const json = (body: unknown, status = 200) =>
    NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
async function handle(req: NextRequest) {
    const admin = await resolveAdmin(req, 'superadmin');
    if (!admin || tenantForInsert(admin) !== PLATFORM_TENANT_ID) return json({ error: '未授权' }, 401);
    try {
        if (req.method === 'POST') {
            if (req.headers.get('content-type')?.split(';')[0] !== 'application/json')
                return json({ error: '请求格式错误' }, 415);
            const parsed = command.safeParse(await req.json().catch(() => null));
            if (!parsed.success) return json({ error: '请检查各项金额、汇率和确认状态。' }, 400);
            const result = await execute(parsed.data, admin.user?.id ?? 'break-glass');
            return json({ ok: true, ...result });
        }
        const slug = req.nextUrl.searchParams.get('history');
        if (slug) return json(await history(slug));
        return json(await overview());
    } catch (error) {
        if (error instanceof ReviewError) return json({ error: error.message }, 409);
        return json({ error: '价格库暂时不可用，请重新加载并核对状态。' }, 503);
    }
}
export { handle as GET, handle as POST };
