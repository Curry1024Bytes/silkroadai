import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { cancelOrder } from '@/lib/order/service';
import { getCurrentUserByToken } from '@/lib/litellm/client';
import { handleApiError } from '@/lib/utils/api';
import { getCurrentUser } from '@/lib/auth/session';

const cancelSchema = z.object({
    token: z.string().min(1),
});

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const { id } = await params;
        const sessionUser = await getCurrentUser(request);
        let userId = sessionUser?.id ?? null;
        if (!sessionUser) {
            const body = await request.json().catch(() => null);
            const parsed = cancelSchema.safeParse(body);

            if (!parsed.success) {
                return NextResponse.json({ error: '请先登录', code: 'AUTH_REQUIRED' }, { status: 401 });
            }

            try {
                const user = await getCurrentUserByToken(parsed.data.token);
                if (!user) return NextResponse.json({ error: '请先登录', code: 'AUTH_REQUIRED' }, { status: 401 });
                userId = user.id;
            } catch {
                return NextResponse.json({ error: '登录态已失效，无法取消订单' }, { status: 401 });
            }
        }

        const outcome = await cancelOrder(id, userId);
        if (outcome === 'already_paid') {
            return NextResponse.json({ success: true, status: 'PAID', message: '订单已支付完成' });
        }
        return NextResponse.json({ success: true });
    } catch (error) {
        return handleApiError(error, '取消订单失败');
    }
}
