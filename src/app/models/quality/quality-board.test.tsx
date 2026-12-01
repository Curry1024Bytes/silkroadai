import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { describe, expect, it } from 'vitest';
import { QualityBoard } from './quality-board';

describe('model quality board', () => {
    it('shows separate half-hour slots and keeps the earliest partial interval in history', () => {
        const rounds = [
            {
                scheduledAt: '2026-11-30T09:30:00.000Z',
                source: 'automatic',
                state: 'anomaly',
                checks: [{ id: 'oldest', kind: 'reasoning', state: 'anomaly', durationMs: null }],
            },
            {
                scheduledAt: '2026-12-01T08:00:00.000Z',
                source: 'automatic',
                state: 'passed',
                checks: [{ id: 'hourly', kind: 'reasoning', state: 'passed', durationMs: null }],
            },
            {
                scheduledAt: '2026-12-01T08:30:00.000Z',
                source: 'manual',
                state: 'incomplete',
                checks: [{ id: 'legacy', kind: 'reasoning', state: 'incomplete', durationMs: null }],
            },
        ];
        const html = renderToStaticMarkup(
            <SWRConfig
                value={{
                    fallback: {
                        '/api/portal/model-quality': {
                            asOf: '2026-12-01T09:15:00.000Z',
                            items: [
                                {
                                    id: 'series',
                                    groupId: 'group',
                                    groupLabel: 'Test group',
                                    modelSlug: 'test-model',
                                    modelLabel: 'Test Model',
                                    protocol: 'responses',
                                    enabled: true,
                                    intervalMinutes: 60,
                                    latestArtwork: null,
                                    rounds,
                                    passRate: 50,
                                    completed: 2,
                                    passed: 1,
                                },
                                {
                                    id: 'another-series',
                                    groupId: 'group',
                                    groupLabel: 'Test group',
                                    modelSlug: 'test-claude',
                                    modelLabel: 'Test Claude',
                                    protocol: 'messages',
                                    enabled: true,
                                    intervalMinutes: 60,
                                    latestArtwork: null,
                                    rounds: [],
                                    passRate: null,
                                    completed: 0,
                                    passed: 0,
                                },
                            ],
                        },
                    },
                }}
            >
                <QualityBoard locale="zh" />
            </SWRConfig>,
        );

        expect(html).toContain('每格 30 分钟');
        expect(html.match(/<article/g)).toHaveLength(1);
        expect(html).toContain('<option value="another-series">Test Claude</option>');
        expect(html.match(/repeat\(48,minmax\(0,1fr\)\)/g)).toHaveLength(2);
        expect(html).toContain('aria-label="12/01 16:00 · 自动 · 推理检测 · 通过"');
        expect(html).toContain('aria-label="12/01 16:30 · 手动 · 推理检测 · 未完成"');
        expect(html).toContain('value="2026-11-30T09:30:00.000Z/automatic"');
        expect(html).toContain('11/30 17:30');
    });
});
