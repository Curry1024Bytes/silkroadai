// Opt in only for a freshly migrated, disposable database on a random Docker port.
import { randomUUID } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { nextProbe, reserveProbe, probeSpend, saveProbeSettings, markSending, dueProbes } from './budget';
import { loadProbeStats } from './public';
import { probeTargets } from './targets';
import { maintainProbes, settleProbe } from './settlement';
import type { PricingModel } from '@newapi/features/pricing/types';
import { MINUTE, type ProbeTarget } from './plan';
const mocks = vi.hoisted(() => ({ logs: vi.fn(), revoke: vi.fn(async () => {}) }));
vi.mock('@/lib/newapi/client', () => ({ queryLogs: mocks.logs }));
vi.mock('@/lib/model-quality/temporary-key', () => ({ cleanupProbeLeases: mocks.revoke }));
const isolated = process.env.PROBE_TEST_DATABASE_URL;
describe.skipIf(!isolated)('platform probes with real PostgreSQL and simulated receipts', () => {
    it('locks claims, prevents duplicate sends, preserves holds across midnight and settles only attributable charges', async () => {
        if (
            !isolated ||
            !/^postgresql:\/\/postgres@127\.0\.0\.1:[3-6]\d{4}\/portal_probe_test$/.test(isolated) ||
            process.env.DATABASE_URL !== isolated
        )
            throw new Error('An isolated local probe database is required');
        const now = new Date('2026-12-15T15:59:00Z');
        const group = await prisma.channelGroup.findFirstOrThrow({
            where: { tenant_id: PLATFORM_TENANT_ID, enabled: true, is_default: true },
        });
        const model = await prisma.catalogModel.create({
            data: {
                tenant_id: PLATFORM_TENANT_ID,
                slug: `sample-${randomUUID()}`,
                vendor: 'anthropic',
                display_name: 'test',
                upstream_map: { [group.key]: { channel_id: group.newapi_channel_ids[0], upstream_model: 'sample' } },
            },
        });
        const [target] = await probeTargets(model.id);
        expect(target.protocol).toBe('messages');
        const owner = { portalUserId: randomUUID(), auth: { userId: 201 } };
        const config = { enabled: true, budget: 1, accountId: owner.portalUserId };
        await saveProbeSettings(config);
        const candidates = await dueProbes([target], now);
        const attempts = await Promise.all(Array.from({ length: 5 }, () => reserveProbe(candidates[0], owner, now)));
        expect(attempts.filter(Boolean)).toHaveLength(1);
        const lease = attempts.find((a) => a !== null)!;
        expect(lease.config_id).toBeNull();
        const id = lease.id;
        await prisma.modelQualityRoundKey.update({ where: { id }, data: { newapi_token_id: 331 } });
        await saveProbeSettings({ ...config, enabled: false });
        expect(await markSending(id, owner.portalUserId, 331, now)).toBe(false);
        await saveProbeSettings(config);
        const sent = await Promise.all([
            markSending(id, owner.portalUserId, 331, now),
            markSending(id, owner.portalUserId, 331, now),
        ]);
        expect(sent.filter(Boolean)).toHaveLength(1);
        expect((await probeSpend(new Date(now.getTime() + 2 * MINUTE))).held.toNumber()).toBeGreaterThan(0);
        const sample = await prisma.modelPlatformProbe.update({
            where: { id },
            data: { state: 'passed', finished_at: now, ttft_ms: 320, tps: 25, duration_ms: 420 },
            include: { lease: true },
        });
        const row = {
            id: 7,
            type: 2,
            request_id: 'receipt',
            token_id: 331,
            user_id: 201,
            token_name: lease.token_name,
            group: target.newapiGroup,
            quota: 20,
        };
        mocks.logs
            .mockResolvedValueOnce({ total: 1, items: [{ ...row, user_id: 202 }] })
            .mockResolvedValueOnce({ total: 2, items: [row, row] });
        await settleProbe(sample);
        expect((await probeSpend(now)).pending).toBe(1);
        await settleProbe(sample);
        expect((await probeSpend(now)).pending).toBe(0);
        expect((await probeSpend(now)).charged.toNumber()).toBeGreaterThan(0);
        const view: PricingModel = {
            id: 1,
            model_name: target.modelSlug,
            enable_groups: [group.key],
            portal: { type: 'chat', tiers: [], pricesByTier: { [group.key]: null } },
        };
        await loadProbeStats([view], now);
        expect(view.portal?.probes?.groups[group.key]).toMatchObject({
            passed: 1,
            ttftMs: 320,
            hours: '-'.repeat(23) + 'p',
        });
        await loadProbeStats([view], new Date(now.getTime() + 1440 * MINUTE));
        expect(view.portal?.probes?.groups).toEqual({});
        const pictures = Array.from({ length: 3 }, (): ProbeTarget => ({
            ...target,
            modelId: randomUUID(),
            protocol: 'images',
        }));
        const claimed = await Promise.all(pictures.map((t) => reserveProbe(nextProbe(t, now)!, owner, now)));
        expect(claimed.filter(Boolean)).toHaveLength(1);
        await maintainProbes(new Date(now.getTime() + 7 * MINUTE));
        expect((await probeSpend(now)).pending).toBe(0);
        expect(mocks.revoke).toHaveBeenCalledOnce();
    });
});
