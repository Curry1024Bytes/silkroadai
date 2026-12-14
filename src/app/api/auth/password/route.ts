import { compare, hash } from 'bcryptjs';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { recentOAuthProvider, signSession } from '@/lib/auth/jwt';
import { isSameOriginPasswordRequest, passwordFields, passwordsMatch } from '@/lib/auth/password-request';
import { getCurrentUser, getSessionCookie, setSessionCookie } from '@/lib/auth/session';
import { prisma } from '@/lib/db';

const schema = z
    .strictObject({
        email: z.string(),
        currentPassword: z.string().min(1).max(128).optional(),
        ...passwordFields,
    })
    .refine(passwordsMatch);

export async function POST(req: NextRequest) {
    if (!isSameOriginPasswordRequest(req)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    const user = await getCurrentUser(req);
    if (!user || user.status !== 'active') return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
    const parsed = schema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'invalid_input' }, { status: 400 });
    const { email, currentPassword, newPassword } = parsed.data;
    if (email !== user.email) return NextResponse.json({ error: 'session_changed' }, { status: 409 });

    const provider = user.password_hash === null ? await recentOAuthProvider(getSessionCookie(req)) : null;
    if (user.password_hash === null) {
        if (!user.email_verified || !provider) return NextResponse.json({ error: 'reauth_required' }, { status: 403 });
    } else if (!currentPassword || !(await compare(currentPassword, user.password_hash))) {
        return NextResponse.json({ error: 'wrong_password' }, { status: 400 });
    }

    const passwordHash = await hash(newPassword, 12);
    try {
        const changed = await prisma.$transaction(async (tx) => {
            // Only one request can change the version that authenticated this session.
            const result = await tx.user.updateMany({
                where: {
                    id: user.id,
                    email,
                    status: 'active',
                    session_token_version: user.session_token_version,
                    ...(provider
                        ? { password_hash: null, email_verified: true, oauth_accounts: { some: { provider } } }
                        : { password_hash: { not: null } }),
                },
                data: { password_hash: passwordHash, session_token_version: { increment: 1 } },
            });
            if (result.count !== 1) return false;
            await tx.passwordResetToken.updateMany({
                where: { user_id: user.id, used_at: null },
                data: { used_at: new Date() },
            });
            return true;
        });
        if (!changed) return NextResponse.json({ error: 'session_changed' }, { status: 409 });
    } catch {
        // A raw Prisma exception may include the hash in the mutation arguments.
        return NextResponse.json({ error: 'save_failed' }, { status: 500 });
    }
    const res = NextResponse.json({ ok: true });
    setSessionCookie(res, await signSession(user.id, user.session_token_version + 1), req);
    return res;
}
