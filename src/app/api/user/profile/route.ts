import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentUser } from '@/lib/auth/session';
import { isSameOriginPasswordRequest } from '@/lib/auth/password-request';
import { prisma } from '@/lib/db';

const profileSchema = z.strictObject({
    nickname: z.string().trim().max(64).nullable(),
});

export async function PATCH(request: NextRequest) {
    if (!isSameOriginPasswordRequest(request)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    const user = await getCurrentUser(request);
    if (!user || user.status !== 'active') return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

    const parsed = profileSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'invalid_input' }, { status: 400 });

    const nickname = parsed.data.nickname?.trim() || null;
    try {
        const updated = await prisma.user.updateMany({
            where: { id: user.id, status: 'active' },
            data: { nickname },
        });
        if (updated.count !== 1) return NextResponse.json({ error: 'account_changed' }, { status: 409 });
    } catch {
        return NextResponse.json({ error: 'save_failed' }, { status: 500 });
    }

    return NextResponse.json({ ok: true, nickname });
}
