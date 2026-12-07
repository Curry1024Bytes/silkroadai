import 'server-only';
import type { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth/session';
import { prisma } from '@/lib/db';
import { loadPartnerPriceDisplay, partnerCanSellModel, resolveDisplayTenant } from '@/lib/partner/display-pricing';
import { listQualityTargets } from './targets';
import { QUALITY_HISTORY_MS, qualityCheckKinds, type QualityProtocol, type QualityState } from './types';

export async function visibleQualityTargets(request: NextRequest) {
    const user = await getCurrentUser(request);
    const tenant = await resolveDisplayTenant(user?.tenant_id ?? null, request.headers.get('host'));
    const [targets, partner] = await Promise.all([listQualityTargets(), loadPartnerPriceDisplay(tenant)]);
    return new Map(
        targets
            .filter((target) => !partner || partnerCanSellModel(partner, target.modelSlug, target.groupKey))
            .map((target) => [qualityTargetKey(target.groupId, target.modelId), target]),
    );
}

export function qualityTargetKey(groupId: string, modelId: string): string {
    return groupId + '/' + modelId;
}

export function qualityHistoryStart(now = new Date()) {
    return new Date(now.getTime() - QUALITY_HISTORY_MS);
}

type Check = {
    id: string;
    scheduled_at: Date;
    source: string;
    kind: string;
    state: string;
    duration_ms: number | null;
};

function qualityRoundSource(source: string): 'automatic' | 'manual' {
    return source === 'manual' ? 'manual' : 'automatic';
}

function summarizeRound(kinds: string[], checks: Check[]): QualityState {
    const states = kinds.map((kind) => checks.find((check) => check.kind === kind)?.state);
    if (states.every((state) => state === 'passed')) return 'passed';
    if (states.every((state) => state === 'passed' || state === 'anomaly')) return 'anomaly';
    if (states.includes('running')) return 'running';
    if (states.includes('queued')) return 'queued';
    if (states.every((state) => state === 'skipped')) return 'skipped';
    return 'incomplete';
}

export function summarizeQualityChecks(protocol: QualityProtocol, history: Check[]) {
    const buckets = new Map<number, Check[]>();
    for (const check of history) {
        const key = check.scheduled_at.getTime();
        const bucket = buckets.get(key) ?? [];
        bucket.push(check);
        buckets.set(key, bucket);
    }
    const kinds = qualityCheckKinds(protocol);
    const rounds = [...buckets]
        .sort(([left], [right]) => left - right)
        .map(([window, rows]) => ({
            scheduledAt: new Date(window).toISOString(),
            source: qualityRoundSource(rows[0].source),
            state: summarizeRound(kinds, rows),
            checks: rows
                .filter((row) => kinds.some((kind) => kind === row.kind))
                .map((row) => ({ id: row.id, kind: row.kind, state: row.state, durationMs: row.duration_ms })),
        }));
    const passed = rounds.filter((round) => round.state === 'passed').length;
    const completed = passed + rounds.filter((round) => round.state === 'anomaly').length;
    return { rounds, passed, completed, passRate: completed ? (passed / completed) * 100 : null };
}

export async function listPublicQuality(request: NextRequest, now = new Date()) {
    const history = { gte: qualityHistoryStart(now), lte: now };
    const configs = await prisma.modelQualityConfig.findMany({
        where: { OR: [{ enabled: true }, { checks: { some: { scheduled_at: history } } }] },
        select: {
            id: true,
            group_id: true,
            model_id: true,
            protocol: true,
            enabled: true,
            interval_minutes: true,
            checks: {
                where: { scheduled_at: history },
                select: { id: true, scheduled_at: true, source: true, kind: true, state: true, duration_ms: true },
            },
        },
        orderBy: { created_at: 'asc' },
    });
    if (!configs.length) return [];
    const visible = await visibleQualityTargets(request);
    const publicConfigs = configs.flatMap((config) => {
        const target = visible.get(qualityTargetKey(config.group_id, config.model_id));
        return target && config.protocol === target.protocol ? [{ config, target }] : [];
    });
    const artworkConfigIds = publicConfigs
        .filter(({ target }) => target.protocol === 'responses')
        .map(({ config }) => config.id);
    const artworkConfigs = artworkConfigIds.length
        ? await prisma.modelQualityConfig.findMany({
              where: { id: { in: artworkConfigIds } },
              select: {
                  id: true,
                  checks: {
                      where: { scheduled_at: history, kind: 'animation', state: 'passed', frames: { isEmpty: false } },
                      orderBy: { scheduled_at: 'desc' },
                      take: 1,
                      select: { id: true, scheduled_at: true, source: true },
                  },
              },
          })
        : [];
    const artworks = new Map(artworkConfigs.map(({ id, checks }) => [id, checks[0]]));

    return publicConfigs.map(({ config, target }) => {
        const artwork = artworks.get(config.id);
        return {
            id: config.id,
            groupId: target.groupId,
            groupLabel: target.groupLabel,
            groupName: target.newapiGroup,
            modelSlug: target.modelSlug,
            modelLabel: target.modelLabel,
            protocol: target.protocol,
            enabled: config.enabled,
            intervalMinutes: config.interval_minutes,
            latestArtwork: artwork
                ? {
                      checkId: artwork.id,
                      scheduledAt: artwork.scheduled_at.toISOString(),
                      source: qualityRoundSource(artwork.source),
                  }
                : null,
            ...summarizeQualityChecks(target.protocol, config.checks),
        };
    });
}
