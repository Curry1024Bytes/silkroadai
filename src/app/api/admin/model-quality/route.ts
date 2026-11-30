import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { prisma } from '@/lib/db';
import {
    loadQualityCredential,
    listQualityTargets,
    listQualityTokens,
    qualityTarget,
} from '@/lib/model-quality/targets';
import { qualityCheckKinds, qualityWindow, qualityWorkerEnabled } from '@/lib/model-quality/types';
import { qualityTargetKey } from '@/lib/model-quality/public';

export const runtime = 'nodejs';

const decimal = z
    .number()
    .min(0.000001)
    .max(100_000)
    .refine((value) => Number(value.toFixed(6)) === value);
const configSchema = z
    .object({
        groupId: z.uuid(),
        modelId: z.uuid(),
        tokenId: z.uuid(),
        enabled: z.boolean(),
        dailyBudgetCny: decimal,
        reservePerCheckCny: decimal,
    })
    .refine(({ dailyBudgetCny, reservePerCheckCny }) => dailyBudgetCny >= 2 * reservePerCheckCny);
const runSchema = z.object({ configId: z.uuid() });

async function requestBody(request: NextRequest): Promise<unknown> {
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) return null;
    return request.json().catch(() => null);
}

function response(data: object, status = 200) {
    return NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

export async function GET(request: NextRequest) {
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);
    try {
        const [targets, configs] = await Promise.all([
            listQualityTargets(),
            prisma.modelQualityConfig.findMany({
                orderBy: { created_at: 'asc' },
                include: {
                    checks: {
                        orderBy: [{ scheduled_at: 'desc' }, { state: 'asc' }],
                        take: 2,
                        select: { scheduled_at: true, state: true },
                    },
                },
            }),
        ]);
        const tokens = await listQualityTokens(targets);
        const byKey = new Map(targets.map((target) => [qualityTargetKey(target.groupId, target.modelId), target]));
        return response({
            workerEnabled: qualityWorkerEnabled(),
            items: configs.map((config) => {
                const target = byKey.get(qualityTargetKey(config.group_id, config.model_id));
                const latest = config.checks[0];
                const states = config.checks
                    .filter((row) => row.scheduled_at.getTime() === latest?.scheduled_at.getTime())
                    .map((row) => row.state);
                const state = states.includes('running')
                    ? 'running'
                    : states.includes('queued')
                      ? 'queued'
                      : states.includes('incomplete')
                        ? 'incomplete'
                        : states.includes('skipped')
                          ? 'skipped'
                          : states.includes('anomaly')
                            ? 'anomaly'
                            : 'passed';
                return {
                    id: config.id,
                    groupId: config.group_id,
                    modelId: config.model_id,
                    tokenId: config.token_id,
                    groupLabel: target?.groupLabel ?? config.group_id,
                    modelSlug: target?.modelSlug ?? config.model_id,
                    modelLabel: target?.modelLabel ?? config.model_id,
                    protocol: config.protocol,
                    enabled: config.enabled,
                    dailyBudgetCny: config.daily_budget_cny.toString(),
                    reservePerCheckCny: config.reserve_per_check_cny.toString(),
                    eligible: Boolean(
                        target &&
                        config.protocol === target.protocol &&
                        tokens.some(
                            (token) =>
                                token.id === config.token_id &&
                                token.groupId === config.group_id &&
                                token.modelSlugs.includes(target.modelSlug),
                        ),
                    ),
                    latestRun: latest ? { scheduledAt: latest.scheduled_at.toISOString(), state } : undefined,
                };
            }),
            targets: targets.map(({ groupId, groupLabel, modelId, modelSlug, modelLabel, protocol }) => ({
                groupId,
                groupLabel,
                modelId,
                modelSlug,
                modelLabel,
                protocol,
            })),
            tokens,
        });
    } catch {
        return response({ error: 'quality_unavailable' }, 503);
    }
}

export async function PUT(request: NextRequest) {
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);
    const parsed = configSchema.safeParse(await requestBody(request));
    if (!parsed.success) return response({ error: 'invalid_input' }, 400);
    const { groupId, modelId, tokenId, enabled, dailyBudgetCny, reservePerCheckCny } = parsed.data;
    const where = { group_id_model_id: { group_id: groupId, model_id: modelId } };
    try {
        const [target, existing] = await Promise.all([
            qualityTarget(groupId, modelId),
            prisma.modelQualityConfig.findUnique({ where }),
        ]);
        const onlyPause =
            !enabled &&
            existing &&
            existing.token_id === tokenId &&
            existing.daily_budget_cny.equals(dailyBudgetCny) &&
            existing.reserve_per_check_cny.equals(reservePerCheckCny);
        if (onlyPause) {
            await prisma.modelQualityConfig.update({ where, data: { enabled: false } });
            return response({ id: existing.id });
        }
        if (!target) return response({ error: 'quality_target_unavailable' }, 409);
        if (!(await loadQualityCredential(target, tokenId)))
            return response({ error: 'quality_token_unavailable' }, 409);
        const settings = {
            token_id: tokenId,
            protocol: target.protocol,
            enabled,
            daily_budget_cny: dailyBudgetCny,
            reserve_per_check_cny: reservePerCheckCny,
        };
        const config = await prisma.modelQualityConfig.upsert({
            where,
            create: { ...settings, group_id: groupId, model_id: modelId },
            update: settings,
            select: { id: true },
        });
        return response({ id: config.id });
    } catch {
        return response({ error: 'quality_unavailable' }, 503);
    }
}

export async function POST(request: NextRequest) {
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);
    const parsed = runSchema.safeParse(await requestBody(request));
    if (!parsed.success) return response({ error: 'invalid_input' }, 400);
    if (!qualityWorkerEnabled()) return response({ error: 'quality_worker_disabled' }, 409);
    try {
        const config = await prisma.modelQualityConfig.findUnique({ where: { id: parsed.data.configId } });
        if (!config) return response({ error: 'quality_config_not_found' }, 404);
        const target = await qualityTarget(config.group_id, config.model_id);
        if (!target || target.protocol !== config.protocol)
            return response({ error: 'quality_target_unavailable' }, 409);
        if (!(await loadQualityCredential(target, config.token_id)))
            return response({ error: 'quality_token_unavailable' }, 409);

        const scheduled_at = qualityWindow();
        const { count } = await prisma.modelQualityCheck.createMany({
            data: qualityCheckKinds(target.protocol).map((kind) => ({ config_id: config.id, scheduled_at, kind })),
            skipDuplicates: true,
        });
        return count
            ? response({ scheduledAt: scheduled_at.toISOString() }, 202)
            : response({ error: 'quality_already_queued' }, 409);
    } catch {
        return response({ error: 'quality_unavailable' }, 503);
    }
}
