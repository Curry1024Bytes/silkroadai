import { beforeEach, describe, expect, it, vi } from 'vitest';

const dependencies = vi.hoisted(() => ({
    currentUser: vi.fn(),
    resolveTenant: vi.fn(),
    partnerDisplay: vi.fn(),
    canSell: vi.fn(),
    targets: vi.fn(),
    configs: vi.fn(),
    check: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        modelQualityConfig: { findMany: dependencies.configs },
        modelQualityCheck: { findFirst: dependencies.check },
    },
}));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser: dependencies.currentUser }));
vi.mock('@/lib/partner/display-pricing', () => ({
    loadPartnerPriceDisplay: dependencies.partnerDisplay,
    partnerCanSellModel: dependencies.canSell,
    resolveDisplayTenant: dependencies.resolveTenant,
}));
vi.mock('./targets', () => ({ listQualityTargets: dependencies.targets }));

import { NextRequest } from 'next/server';
import { GET as checkDetail } from '@/app/api/portal/model-quality/[checkId]/route';
import { listPublicQuality, qualityHistoryStart, summarizeQualityChecks } from './public';
import { qualityWindow } from './types';

const checkId = 'cc5136d3-1d1f-4c73-9c37-805eb512425f';
const request = new NextRequest('http://test.local/api/portal/model-quality');
const target = {
    groupId: 'group-id',
    groupKey: 'tier-key',
    groupLabel: 'GPT route',
    newapiGroup: 'internal',
    modelId: 'model-id',
    modelSlug: 'gpt-example',
    modelLabel: 'GPT Example',
    protocol: 'responses' as const,
};

beforeEach(() => {
    vi.resetAllMocks();
    dependencies.currentUser.mockResolvedValue(null);
    dependencies.resolveTenant.mockResolvedValue('tenant');
    dependencies.partnerDisplay.mockResolvedValue(null);
    dependencies.targets.mockResolvedValue([target]);
});

describe('customer quality results', () => {
    it('excludes incomplete rounds and shows zero as a valid pass rate', () => {
        const recent = new Date('2026-11-30T09:30:00Z');
        const earlier = new Date('2026-11-30T09:00:00Z');
        const check = (kind: string, state: string, scheduled_at: Date) => ({
            id: kind + scheduled_at.toISOString(),
            kind,
            state,
            scheduled_at,
            duration_ms: null,
        });
        const report = summarizeQualityChecks('messages', [
            check('reasoning', 'passed', recent),
            check('tool', 'anomaly', recent),
            check('reasoning', 'passed', earlier),
            check('tool', 'incomplete', earlier),
        ]);
        expect(report).toMatchObject({ passRate: 0, completed: 1, passed: 0 });
        expect(report.rounds.map((round) => round.state)).toEqual(['incomplete', 'anomaly']);
        expect(qualityHistoryStart(new Date('2026-11-30T09:48:01Z')).toISOString()).toBe('2026-11-29T09:48:01.000Z');
    });

    it('applies the current catalog/partner policy to both IDs and the index', async () => {
        dependencies.partnerDisplay.mockResolvedValue({ tenantId: 'partner' });
        dependencies.canSell.mockReturnValue(false);
        dependencies.configs.mockResolvedValue([
            {
                id: 'config-id',
                group_id: target.groupId,
                model_id: target.modelId,
                protocol: target.protocol,
                checks: [],
            },
        ]);
        dependencies.check.mockResolvedValue({
            id: checkId,
            scheduled_at: qualityWindow(),
            state: 'passed',
            config: { group_id: target.groupId, model_id: target.modelId, protocol: target.protocol },
        });
        expect(await listPublicQuality(request)).toEqual([]);
        expect((await checkDetail(request, { params: Promise.resolve({ checkId }) })).status).toBe(404);
        expect(dependencies.canSell).toHaveBeenCalledWith({ tenantId: 'partner' }, target.modelSlug, target.groupKey);
    });

    it('publishes an explicit projection and holds expected answers while the check runs', async () => {
        dependencies.check.mockResolvedValue({
            id: checkId,
            kind: 'reasoning',
            scheduled_at: qualityWindow(),
            state: 'running',
            duration_ms: null,
            prompt: 'question',
            expected: 'answer',
            answer: '',
            reason: '',
            frames: [],
            actual_cny: 42,
            request_id: 'private-id',
            config: { group_id: target.groupId, model_id: target.modelId, protocol: target.protocol },
        });
        const result = await checkDetail(request, { params: Promise.resolve({ checkId }) });
        expect(result.status).toBe(200);
        const { check } = await result.json();
        expect(check).toEqual({
            id: checkId,
            kind: 'reasoning',
            scheduledAt: qualityWindow().toISOString(),
            state: 'running',
            durationMs: null,
            prompt: '',
            expected: '',
            answer: '',
            reason: '',
            frames: [],
        });
    });
});
