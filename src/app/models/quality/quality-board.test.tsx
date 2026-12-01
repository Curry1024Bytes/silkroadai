import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { describe, expect, it } from 'vitest';
import { QualityBoard } from './quality-board';

describe('hourly quality timeline', () => {
    it('shows distinct half-hour results within a cell and retains the partial first hour in history', () => {
        const rounds = [
            {
                scheduledAt: '2026-11-30T09:30:00.000Z',
                state: 'anomaly',
                checks: [{ id: 'oldest', kind: 'reasoning', state: 'anomaly', durationMs: null }],
            },
            {
                scheduledAt: '2026-12-01T08:00:00.000Z',
                state: 'passed',
                checks: [{ id: 'hourly', kind: 'reasoning', state: 'passed', durationMs: null }],
            },
            {
                scheduledAt: '2026-12-01T08:30:00.000Z',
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
                                    groupLabel: 'Test group',
                                    modelSlug: 'test-model',
                                    modelLabel: 'Test Model',
                                    protocol: 'responses',
                                    rounds,
                                    passRate: 50,
                                    completed: 2,
                                    passed: 1,
                                },
                            ],
                        },
                    },
                }}
            >
                <QualityBoard locale="zh" />
            </SWRConfig>,
        );

        expect(html).toContain('每格 1 小时');
        expect(html.match(/repeat\(24,minmax\(0,1fr\)\)/g)).toHaveLength(2);
        expect(html).toContain('aria-label="12/01 16:00 · 推理检测 · 通过"');
        expect(html).toContain('aria-label="12/01 16:30 · 推理检测 · 未完成"');
        expect(html).toContain('value="2026-11-30T09:30:00.000Z"');
        expect(html).toContain('11/30 17:30');
    });
});
