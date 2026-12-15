import 'server-only';
import type { ModelQualityRoundKey } from '@prisma/client';
import { prisma } from '@/lib/db';
import { modelQualityOrigin } from '@/lib/model-quality/protocol';
import { qualitySchedulersAvailable } from '@/lib/model-quality/settings';
import { findQualityMonitorAccount } from '@/lib/model-quality/targets';
import { getRoundCredential } from '@/lib/model-quality/temporary-key';
import { dueProbes, markSending, MAX_ACTIVE, probeSpend, readProbeSettings, reserveProbe } from './budget';
import { executeProbe } from './protocol';
import { maintainProbes } from './settlement';
import { probeTargets } from './targets';
import { type ProbeTarget } from './plan';

export async function dispatchProbe(origin: string, target: ProbeTarget, lease: ModelQualityRoundKey) {
    const id = lease.id;
    try {
        const credential = await getRoundCredential(lease);
        if (!credential || credential.newapiUserId !== lease.newapi_user_id) return;
        const current = (await probeTargets(target.modelId)).find((t) => t.groupId === target.groupId);
        if (
            !current ||
            current.protocol !== target.protocol ||
            current.groupKey !== lease.group_key ||
            current.newapiGroup !== lease.newapi_group ||
            current.modelSlug !== lease.model_slug
        )
            return;
        const now = new Date();
        if (!qualitySchedulersAvailable()) return;
        if (!(await markSending(id, lease.portal_user_id, credential.newapiTokenId, now))) return;
        const result = await executeProbe(
            { origin, protocol: target.protocol, model: target.modelSlug, key: credential.key },
            async (receipt) => {
                await prisma.modelPlatformProbe.updateMany({
                    where: { id, state: 'sending' },
                    data: { request_id: receipt.requestId, proxy_retried: receipt.proxyRetried },
                });
            },
        );
        await prisma.modelPlatformProbe.updateMany({
            where: { id, state: 'sending' },
            data: { ...result, finished_at: new Date() },
        });
    } finally {
        // Only a pre-send failure may release funds without a log receipt, even across process crashes.
        await prisma.modelPlatformProbe.updateMany({
            where: { id, state: 'preparing' },
            data: {
                state: 'skipped',
                reason: 'not_dispatched',
                finished_at: new Date(),
                actual_cny: 0,
                reservation_cny: 0,
            },
        });
    }
}

let timer: ReturnType<typeof setInterval> | null = null;
let busy = false;
let cleaning = false;
let lastCleanup = 0;
const running = new Set<string>();
export async function runPlatformProbes() {
    if (busy || !qualitySchedulersAvailable()) return;
    busy = true;
    try {
        const now = new Date();
        if (!cleaning && now.getTime() - lastCleanup >= 15000) {
            cleaning = true;
            lastCleanup = now.getTime();
            void maintainProbes(now)
                .catch(() => console.warn('[platform-probes] maintenance failed'))
                .finally(() => {
                    cleaning = false;
                });
        }
        if (running.size >= MAX_ACTIVE) return;
        const settings = await readProbeSettings();
        const origin = modelQualityOrigin();
        if (!settings.enabled || !origin || !settings.accountId) return;
        const { used } = await probeSpend(now);
        if (used.plus(0.05).gt(settings.budget)) return;
        const account = await findQualityMonitorAccount(settings.accountId);
        if (!account) return;
        const candidates = await dueProbes(await probeTargets(), now);
        for (const candidate of candidates) {
            if (candidate.target.protocol === 'images' && used.plus(0.5).gt(settings.budget)) continue;
            const lease = await reserveProbe(candidate, account);
            if (!lease) break;
            running.add(lease.id);
            void dispatchProbe(origin, candidate.target, lease)
                .catch(() => console.warn('[platform-probes] dispatch interrupted', { id: lease.id }))
                .finally(() => running.delete(lease.id));
            // Smooth catch-up after enabling or restarting; never burst the whole catalog.
            break;
        }
    } finally {
        busy = false;
    }
}
export function startPlatformProbeScheduler() {
    if (timer || !qualitySchedulersAvailable()) return;
    timer = setInterval(() => {
        void runPlatformProbes().catch(() => console.warn('[platform-probes] scheduler tick failed'));
    }, 5000);
}
