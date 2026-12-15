import 'server-only';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import type { PricingModel } from '@newapi/features/pricing/types';
import type { ProbeStats } from '@/lib/models/plaza-types';
import { readProbeSettings } from './budget';
import { HISTORY } from './plan';

type Bucket = {
    slug: string;
    tier: string;
    bucket: number;
    passed: number;
    failed: number;
    unknown: number;
    disabled?: number;
    latest: Date;
    ttft: number;
    ttftCount: number;
    speed: number;
    speedCount: number;
    duration: number;
    durationCount: number;
};

// Keep all 24 hours, including empty ones. Only exact, currently visible tariff memberships leave the server.
export function attachProbeStats(models: PricingModel[], rows: Bucket[], now: Date, paused: boolean) {
    const grouped = new Map<string, Bucket[]>();
    for (const row of rows) {
        const key = `${row.slug}\0${row.tier}`;
        const group = grouped.get(key) ?? [];
        group.push(row);
        grouped.set(key, group);
    }
    for (const model of models) {
        const tariff = model.portal;
        if (!tariff || tariff.type === 'audio' || tariff.type === 'video') continue;
        const groups: Record<string, ProbeStats> = Object.create(null);
        for (const tier of Object.keys(tariff.pricesByTier)) {
            const points = grouped.get(`${model.model_name}\0${tier}`);
            if (!points?.length) continue;
            const hours = Array.from({ length: 24 }, () => '-');
            let passed = 0,
                failed = 0,
                unknown = 0,
                latest = 0,
                ttft = 0,
                speed = 0,
                duration = 0,
                ttftCount = 0,
                speedCount = 0,
                durationCount = 0;
            for (const p of points) {
                if (p.disabled && !p.passed && !p.failed && !p.unknown) {
                    latest = Math.max(latest, p.latest.getTime());
                    continue;
                }
                hours[p.bucket] = p.failed ? (p.passed ? 'm' : 'f') : p.unknown ? '?' : 'p';
                passed += p.passed;
                failed += p.failed;
                unknown += p.unknown;
                latest = Math.max(latest, p.latest.getTime());
                ttft += p.ttft;
                ttftCount += p.ttftCount;
                speed += p.speed;
                speedCount += p.speedCount;
                duration += p.duration;
                durationCount += p.durationCount;
            }
            groups[tier] = {
                ...(points.some((p) => p.disabled && p.latest.getTime() === latest) ? { disabled: true } : {}),
                hours: hours.join(''),
                passed,
                failed,
                unknown,
                latest,
                ttftMs: ttftCount ? Math.round(ttft / ttftCount) : null,
                tps: speedCount ? Math.round((speed * 10) / speedCount) / 10 : null,
                durationMs: durationCount ? Math.round(duration / durationCount) : null,
            };
        }
        // React Server Components require a plain object at the client boundary.
        tariff.probes = { asOf: now.getTime(), paused, groups: { ...groups } };
    }
}

export async function loadProbeStats(models: PricingModel[], now = new Date()) {
    if (!models.length) return;
    const settings = await readProbeSettings();
    if (!settings.enabled && !settings.accountId) return;
    const start = new Date(now.getTime() - HISTORY);
    const rows = await prisma.$queryRaw<Bucket[]>`
        SELECT p.model_slug AS slug,p.group_key AS tier,
            LEAST(23,FLOOR(EXTRACT(EPOCH FROM (p.finished_at - ${start}::timestamp)) / 3600)::int) AS bucket,
            MAX(p.finished_at) AS latest,
            COUNT(*) FILTER (WHERE p.state='passed')::int AS passed,
            COUNT(*) FILTER (WHERE p.state='failed' AND p.reason IS DISTINCT FROM 'http_400')::int AS failed,
            COUNT(*) FILTER (WHERE p.reason='image_group_disabled')::int AS disabled,
            COUNT(*) FILTER (WHERE p.state='unknown' OR p.reason='http_400')::int AS unknown,
            COALESCE(SUM(p.ttft_ms),0)::float8 AS ttft,COUNT(p.ttft_ms)::int AS "ttftCount",
            COALESCE(SUM(p.tps),0)::float8 AS speed, COUNT(p.tps)::int AS "speedCount",
            COALESCE(SUM(p.duration_ms) FILTER (WHERE p.state='passed'),0)::float8 AS duration,
            COUNT(p.duration_ms) FILTER (WHERE p.state='passed')::int AS "durationCount"
        FROM model_platform_probes p
        JOIN model_quality_round_keys k ON k.id=p.id AND k.config_id IS NULL
        JOIN channel_groups g ON g.id=p.group_id AND g.key=p.group_key AND g.newapi_group=k.newapi_group
        JOIN catalog_models m ON m.id=p.model_id AND m.slug=p.model_slug AND m.tenant_id=g.tenant_id
        WHERE g.tenant_id=${PLATFORM_TENANT_ID}::uuid AND g.enabled AND g.upstream_present AND m.enabled AND NOT m.archived
            AND p.finished_at > ${start} AND p.finished_at <= ${now} AND (p.state IN ('passed','failed','unknown') OR p.reason='image_group_disabled')
        GROUP BY p.model_slug,p.group_key,bucket`;
    attachProbeStats(models, rows, now, !settings.enabled);
}
