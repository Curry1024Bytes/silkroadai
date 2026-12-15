import { NextRequest, NextResponse } from 'next/server';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { prisma } from '@/lib/db';
import { probeSettingsSchema, probeSpend, readProbeSettings, saveProbeSettings } from '@/lib/model-probes/budget';
import { probeTargets } from '@/lib/model-probes/targets';
import { modelQualityOrigin } from '@/lib/model-quality/protocol';
import { qualitySchedulersAvailable } from '@/lib/model-quality/settings';
import { findQualityMonitorAccount } from '@/lib/model-quality/targets';
import { getTokenRevocationCustomerIdentity } from '@/lib/newapi/client';

function response(data: object, status = 200) {
    return NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
}
export async function GET(request: NextRequest) {
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);
    try {
        const now = new Date();
        const [settings, spend, targets, recent] = await Promise.all([
            readProbeSettings(),
            probeSpend(now),
            probeTargets(),
            prisma.modelPlatformProbe.findMany({
                where: { finished_at: { not: null }, state: { in: ['failed', 'unknown', 'skipped'] } },
                orderBy: { finished_at: 'desc' },
                take: 5,
                select: {
                    group_key: true,
                    model_slug: true,
                    finished_at: true,
                    state: true,
                    reason: true,
                    attempt: true,
                },
            }),
        ]);
        const images = targets.filter((t) => t.protocol === 'images').length;
        return response({
            ...settings,
            available: qualitySchedulersAvailable() && !!modelQualityOrigin(),
            images,
            hourly: targets.length - images,
            charged: spend.charged.toNumber(),
            held: spend.held.toNumber(),
            sent: spend.sent,
            pending: spend.pending,
            recent,
        });
    } catch {
        return response({ error: 'probe_unavailable' }, 503);
    }
}
export async function PATCH(request: NextRequest) {
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? ''))
        return response({ error: 'invalid_input' }, 400);
    const parsed = probeSettingsSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return response({ error: 'invalid_input' }, 400);
    try {
        const settings = parsed.data;
        if (settings.enabled) {
            if (!qualitySchedulersAvailable() || !modelQualityOrigin())
                return response({ error: 'scheduler_unavailable' }, 409);
            const account = await findQualityMonitorAccount(settings.accountId);
            if (!account) return response({ error: 'account_unavailable' }, 409);
            const identity = await getTokenRevocationCustomerIdentity(account.auth);
            if (identity.id !== account.auth.userId || identity.status !== 1)
                return response({ error: 'account_unavailable' }, 409);
        } else {
            settings.accountId = (await readProbeSettings()).accountId;
        }
        await saveProbeSettings(settings);
        return response({ success: true });
    } catch {
        return response({ error: 'probe_unavailable' }, 503);
    }
}
