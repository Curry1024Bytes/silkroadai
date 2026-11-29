import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { resolveAdmin } from '@/lib/admin/auth';
import { activatePartnerOffline } from '@/lib/order/partner-funding';
import { handleApiError } from '@/lib/utils/api';

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const fetchSite = request.headers.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return unauthorizedResponse(request);
    const origin = request.headers.get('origin');
    const host = request.headers.get('host') ?? request.nextUrl.host;
    if (origin && (!URL.canParse(origin) || new URL(origin).host !== host)) return unauthorizedResponse(request);

    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);

    const { id } = await params;
    if (!z.guid().safeParse(id).success) return NextResponse.json({ error: '客户不存在' }, { status: 404 });

    try {
        const result = await activatePartnerOffline(id, admin.user ? `admin:${admin.user.id}` : 'admin:break-glass');
        return NextResponse.json(result);
    } catch (error) {
        return handleApiError(error, '设置代理失败', request);
    }
}
