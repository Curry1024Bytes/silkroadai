import 'server-only';
import type { ModelQualityRoundKey } from '@prisma/client';
import { prisma } from '@/lib/db';
import { modelQualityOrigin } from '@/lib/model-quality/protocol';
import { qualitySchedulersAvailable } from '@/lib/model-quality/settings';
import { findQualityMonitorAccount } from '@/lib/model-quality/targets';
import { getProbeCredentials } from '@/lib/model-quality/temporary-key';
import {
    BATCH_SIZE,
    BATCH_DELAY,
    dueProbes,
    markSending,
    MAX_ACTIVE,
    probeSpend,
    readProbeSettings,
    reserveProbe,
} from './budget';
import { executeProbe } from './protocol';
import { maintainProbes } from './settlement';
import { probeTargets } from './targets';
import { type ProbeTarget } from './plan';

type Credential = { key: string; newapiUserId: number; newapiTokenId: number };
async function dispatchProbe(
    origin: string,
    target: ProbeTarget,
    lease: ModelQualityRoundKey,
    credential: Credential | undefined,
) {
    const id = lease.id;
    try {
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
            { id, origin, protocol: target.protocol, model: target.modelSlug, key: credential.key },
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
let nextBatch = 0;
async function sendBatch(origin: string, items: { lease: ModelQualityRoundKey; target: ProbeTarget }[]) {
    const keys = await getProbeCredentials(items.map((p) => p.lease)).catch(() => new Map<string, Credential>());
    const queue = [...items];
    const consume = async () => {
        for (let item = queue.shift(); item; item = queue.shift()) {
            const { target, lease } = item;
            await dispatchProbe(origin, target, lease, keys.get(lease.id)).catch(() =>
                console.warn('[platform-probes] dispatch interrupted', { id: lease.id }),
            );
            keys.delete(lease.id);
            if (queue.length) await new Promise((resolve) => setTimeout(resolve, 3500));
        }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_ACTIVE, items.length) }, consume));
}
export async function runPlatformProbes() {
    if (!qualitySchedulersAvailable()) return;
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
    if (busy || now.getTime() < nextBatch) return;
    busy = true;
    try {
        const settings = await readProbeSettings();
        const origin = modelQualityOrigin();
        if (!settings.enabled || !origin || !settings.accountId) return;
        const { used } = await probeSpend(now);
        if (used.plus(0.05).gt(settings.budget)) return;
        const account = await findQualityMonitorAccount(settings.accountId);
        if (!account) return;
        const candidates = await dueProbes(await probeTargets(), now);
        const items: { lease: ModelQualityRoundKey; target: ProbeTarget }[] = [];
        if (!candidates.length) return;
        nextBatch = now.getTime() + BATCH_DELAY;
        for (const candidate of candidates) {
            if (candidate.target.protocol === 'images' && used.plus(0.5).gt(settings.budget)) continue;
            const lease = await reserveProbe(candidate, account);
            if (!lease) {
                if (candidate.target.protocol === 'images') continue;
                break;
            }
            items.push({ target: candidate.target, lease });
            if (items.length >= BATCH_SIZE) break;
        }
        if (items.length) await sendBatch(origin, items);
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
