import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { isPartnerTenant } from '@/lib/partner/group';
import { adminAction, changeDemo, demoResponse, demoWriteAllowed, readDemo } from '@/lib/partner/demo';

type Context = { params: Promise<{ id: string }> };

async function handle(request: NextRequest, { params }: Context) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin || (admin.user && admin.user.status !== 'active')) return unauthorizedResponse(request);
    const tenantId = (await params).id.toLowerCase();
    if (!z.guid().safeParse(tenantId).success || !isPartnerTenant(tenantId))
        return demoResponse({ error: 'invalid_tenant', status: 400 });
    if (request.method === 'GET') return demoResponse(await readDemo(tenantId));
    if (!demoWriteAllowed(request)) return demoResponse(null);
    const parsed = adminAction.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return demoResponse({ error: 'invalid_input', status: 400 });
    return demoResponse(await changeDemo(tenantId, { admin, input: parsed.data }));
}
export { handle as GET, handle as PUT };
