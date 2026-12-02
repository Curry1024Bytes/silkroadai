import { after, NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveAdmin } from '@/lib/admin/auth';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { prisma } from '@/lib/db';
import {
    findQualityMonitorAccount,
    listQualityMonitorAccounts,
    listQualityTargets,
    qualityTarget,
} from '@/lib/model-quality/targets';
import { qualityIntervalSchema } from '@/lib/model-quality/types';
import {
    monitorSettingsSchema,
    qualitySchedulersAvailable,
    qualityWorkerEnabled,
    readQualityBoardVisibility,
    readQualityMonitorSettings,
    saveQualityBoardVisibility,
    saveQualityMonitorSettings,
} from '@/lib/model-quality/settings';
import { getTokenRevocationCustomerIdentity } from '@/lib/newapi/client';
import { dispatchManualQualityRound, enqueueManualQualityRound } from '@/lib/model-quality/worker';
import { qualityTargetKey } from '@/lib/model-quality/public';

export const runtime = 'nodejs';

const configSchema = z.object({
    groupId: z.uuid(),
    modelId: z.uuid(),
    enabled: z.boolean(),
    intervalMinutes: qualityIntervalSchema,
});
const settingsPatchSchema = z.union([z.strictObject({ publicVisible: z.boolean() }), monitorSettingsSchema.strict()]);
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
        const [targets, settings, accounts, configs, publicVisible] = await Promise.all([
            listQualityTargets(),
            readQualityMonitorSettings(),
            listQualityMonitorAccounts(),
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
            readQualityBoardVisibility(),
        ]);
        const byKey = new Map(targets.map((target) => [qualityTargetKey(target.groupId, target.modelId), target]));
        const unresolvedGroups = [
            ...new Set(
                configs
                    .filter((config) => !byKey.has(qualityTargetKey(config.group_id, config.model_id)))
                    .map((config) => config.group_id),
            ),
        ];
        const groupLabels = new Map(
            unresolvedGroups.length
                ? (
                      await prisma.channelGroup.findMany({
                          where: { id: { in: unresolvedGroups } },
                          select: { id: true, display_name: true, newapi_group: true },
                      })
                  ).map((group) => [group.id, group])
                : [],
        );
        return response({
            workerEnabled: qualityWorkerEnabled(settings),
            monitorAccountReady: accounts.some(({ id }) => id === settings.accountId),
            monitoring: { ...settings, accounts },
            publicVisible,
            items: configs.map((config) => {
                const target = byKey.get(qualityTargetKey(config.group_id, config.model_id));
                const group = groupLabels.get(config.group_id);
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
                    groupLabel: target?.groupLabel ?? group?.display_name ?? config.group_id,
                    newapiGroup: target?.newapiGroup ?? group?.newapi_group,
                    modelSlug: target?.modelSlug ?? config.model_id,
                    modelLabel: target?.modelLabel ?? config.model_id,
                    protocol: config.protocol,
                    enabled: config.enabled,
                    intervalMinutes: config.interval_minutes,
                    eligible: Boolean(target && config.protocol === target.protocol),
                    latestRun: latest ? { scheduledAt: latest.scheduled_at.toISOString(), state } : undefined,
                };
            }),
            targets: targets.map(({ groupId, groupLabel, newapiGroup, modelId, modelSlug, modelLabel, protocol }) => ({
                groupId,
                groupLabel,
                newapiGroup,
                modelId,
                modelSlug,
                modelLabel,
                protocol,
            })),
        });
    } catch {
        return response({ error: 'quality_unavailable' }, 503);
    }
}

export async function PATCH(request: NextRequest) {
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);
    const parsed = settingsPatchSchema.safeParse(await requestBody(request));
    if (!parsed.success) return response({ error: 'invalid_input' }, 400);
    const settings = parsed.data;
    try {
        if ('publicVisible' in settings) {
            await saveQualityBoardVisibility(settings.publicVisible);
            return response({ success: true });
        }
        if (settings.enabled && !qualitySchedulersAvailable())
            return response({ error: 'quality_worker_disabled' }, 409);
        const current = await readQualityMonitorSettings();
        if (settings.enabled || (settings.accountId && settings.accountId !== current.accountId)) {
            const account = await findQualityMonitorAccount(settings.accountId);
            if (!account) return response({ error: 'quality_monitor_account_unavailable' }, 409);
            try {
                const identity = await getTokenRevocationCustomerIdentity(account.auth);
                if (identity.id !== account.auth.userId || identity.status !== 1)
                    return response({ error: 'quality_monitor_account_unavailable' }, 409);
            } catch {
                return response({ error: 'quality_monitor_account_unavailable' }, 409);
            }
        }
        await saveQualityMonitorSettings(settings);
        return response({ success: true });
    } catch {
        return response({ error: 'quality_unavailable' }, 503);
    }
}

export async function PUT(request: NextRequest) {
    if (!(await resolveAdmin(request, 'superadmin'))) return unauthorizedResponse(request);
    const parsed = configSchema.safeParse(await requestBody(request));
    if (!parsed.success) return response({ error: 'invalid_input' }, 400);
    const { groupId, modelId, enabled, intervalMinutes } = parsed.data;
    const where = { group_id_model_id: { group_id: groupId, model_id: modelId } };
    try {
        const [target, existing] = await Promise.all([
            qualityTarget(groupId, modelId),
            prisma.modelQualityConfig.findUnique({ where }),
        ]);
        const onlyPause = !enabled && existing && existing.interval_minutes === intervalMinutes;
        if (onlyPause) {
            await prisma.modelQualityConfig.update({ where, data: { enabled: false } });
            return response({ id: existing.id });
        }
        if (!target) return response({ error: 'quality_target_unavailable' }, 409);
        if (enabled) {
            const settings = await readQualityMonitorSettings();
            if (qualityWorkerEnabled(settings) && !(await findQualityMonitorAccount(settings.accountId)))
                return response({ error: 'quality_monitor_account_unavailable' }, 409);
        }
        const settings = {
            protocol: target.protocol,
            enabled,
            interval_minutes: intervalMinutes,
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
    try {
        const settings = await readQualityMonitorSettings();
        if (!qualityWorkerEnabled(settings)) return response({ error: 'quality_worker_disabled' }, 409);
        const config = await prisma.modelQualityConfig.findUnique({ where: { id: parsed.data.configId } });
        if (!config) return response({ error: 'quality_config_not_found' }, 404);
        const target = await qualityTarget(config.group_id, config.model_id);
        if (!target || target.protocol !== config.protocol)
            return response({ error: 'quality_target_unavailable' }, 409);
        if (!(await findQualityMonitorAccount(settings.accountId)))
            return response({ error: 'quality_monitor_account_unavailable' }, 409);

        const scheduledAt = await enqueueManualQualityRound(config.id);
        if (!scheduledAt) return response({ error: 'quality_manual_in_progress' }, 409);

        after(async () => {
            try {
                await dispatchManualQualityRound(config.id, scheduledAt);
            } catch {
                console.warn('[model-quality] manual round dispatch failed', { configId: config.id });
            }
        });
        return response({ scheduledAt: scheduledAt.toISOString() }, 202);
    } catch {
        return response({ error: 'quality_unavailable' }, 503);
    }
}
