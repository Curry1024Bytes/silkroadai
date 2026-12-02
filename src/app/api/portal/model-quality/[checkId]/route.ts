import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { qualityHistoryStart, qualityTargetKey, visibleQualityTargets } from '@/lib/model-quality/public';
import { readQualityBoardVisibility } from '@/lib/model-quality/settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, { params }: { params: Promise<{ checkId: string }> }) {
    const headers = { 'Cache-Control': 'private, no-store' };
    const notFound = () => NextResponse.json({ error: 'not_found' }, { status: 404, headers });
    const { checkId } = await params;
    if (!z.uuid().safeParse(checkId).success) return notFound();
    try {
        if (!(await readQualityBoardVisibility())) return notFound();
        const now = new Date();
        const check = await prisma.modelQualityCheck.findFirst({
            where: { id: checkId, scheduled_at: { gte: qualityHistoryStart(now), lte: now } },
            select: {
                id: true,
                scheduled_at: true,
                kind: true,
                state: true,
                duration_ms: true,
                prompt: true,
                expected: true,
                answer: true,
                reason: true,
                frames: true,
                config: { select: { group_id: true, model_id: true, protocol: true } },
            },
        });
        if (!check) return notFound();
        const target = (await visibleQualityTargets(request)).get(
            qualityTargetKey(check.config.group_id, check.config.model_id),
        );
        if (!target || target.protocol !== check.config.protocol) return notFound();
        const pending = check.state === 'queued' || check.state === 'running';
        return NextResponse.json(
            {
                check: {
                    id: check.id,
                    kind: check.kind,
                    state: check.state,
                    scheduledAt: check.scheduled_at.toISOString(),
                    durationMs: check.duration_ms,
                    prompt: pending ? '' : check.prompt,
                    expected: pending ? '' : check.expected,
                    answer: pending ? '' : check.answer,
                    reason: check.reason,
                    frames: pending ? [] : check.frames,
                },
            },
            { headers },
        );
    } catch {
        return NextResponse.json({ error: 'quality_unavailable' }, { status: 503, headers });
    }
}
