import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { simulateDemo } from '@/lib/partner/demo-simulation';
import { defaultDemoConfig, type DemoLedger, type DemoSession } from '@/lib/partner/demo-types';
import { PartnerDemoView } from './PartnerDemoView';
import { balanceHistory, overview } from './report';

const midnight = Date.parse('2026-12-21T00:00:00+08:00');
const now = midnight + 2 * 3_600_000;
const session: DemoSession = {
    config: { ...defaultDemoConfig, customers: 2, historyDays: 0, initialBalance: 100, models: ['video'] },
    startedAt: midnight - 10,
    expiresAt: midnight + 86_400_000,
    seed: 7,
    pauses: [{ start: midnight, end: null }],
    manual: [
        { at: midnight - 1, customerId: 1, model: 'video' },
        { at: midnight, customerId: 2, model: 'video' },
    ],
};
const ledger = simulateDemo(session, now);

describe('partner demo reports', () => {
    it('uses Beijing midnight, separates recharges from calls and retains current customer balances', () => {
        const before = overview(ledger, 'yesterday', midnight);
        const after = overview(ledger, 'today', midnight);
        expect(before.entries.map((event) => event.customerId)).toEqual([1]);
        expect(before.recharges).toHaveLength(2);
        expect(after.entries.map((event) => event.customerId)).toEqual([2]);
        expect(after.total).toEqual({ spend: 1000, cost: 600, profit: 400, calls: 1, recharge: 0 });
        expect(after.customers[0]).toMatchObject({ balance: ledger.customers[0].balance, spend: 0, cost: 0, calls: 0 });
        expect(after.customers[1]).toMatchObject(after.total);
        expect(before.trend(now).points).toHaveLength(24);
        expect(after.trend(now)).toEqual({
            unit: 'hour',
            points: [
                { label: '00:00', spend: 10, cost: 6, profit: 4 },
                { label: '01:00', spend: 0, cost: 0, profit: 0 },
                { label: '02:00', spend: 0, cost: 0, profit: 0 },
            ],
        });
        expect(overview(ledger, 'all', midnight).trend(now)).toEqual({
            unit: 'day',
            points: [
                { label: '2026-12-20', spend: 10, cost: 6, profit: 4 },
                { label: '2026-12-21', spend: 10, cost: 6, profit: 4 },
            ],
        });
    });

    it('reports signed refunds and failed calls while only settled money moves the wallet', () => {
        const base = ledger.events.at(-1)!;
        const adjusted: DemoLedger = {
            ...ledger,
            balance: 9400,
            cost: 600,
            spend: 1000,
            events: [
                ...ledger.events,
                { ...base, id: 5, at: midnight + 1, kind: 'refund', retail: -1000, cost: -600 },
                { ...base, id: 6, at: midnight + 2, kind: 'failed', retail: 0, cost: 0 },
            ],
        };
        const report = overview(adjusted, 'today', midnight);
        expect(report.total).toEqual({ spend: 0, cost: 0, profit: 0, recharge: 0, calls: 2 });
        expect(report.entries.map((e) => e.kind)).toEqual(['failed', 'refund', 'consume']);
        expect(balanceHistory(adjusted).map(({ event, after }) => [event.kind, after])).toEqual([
            ['refund', 9400],
            ['consume', 8800],
            ['consume', 9400],
        ]);
    });
});

describe('partner demo screens', () => {
    it.each([
        ['dashboard', '客户贡献排行', 'Top customers'],
        ['customers', 'demo001@example.invalid', 'demo001@example.invalid'],
        ['earnings', '客户扣款', 'Seedance 2.0'],
        ['wallet', '运营余额变动', 'Balance history'],
    ] as const)('renders %s without live links or payment forms', (tab, zh, en) => {
        for (const locale of ['zh', 'en'] as const) {
            const onSimulate = vi.fn();
            const html = renderToStaticMarkup(
                <PartnerDemoView
                    ledger={ledger}
                    config={session.config}
                    initialTab={tab}
                    now={now}
                    locale={locale}
                    onSimulate={onSimulate}
                    busy={false}
                />,
            );
            expect(html).toContain(locale === 'zh' ? zh : en);
            expect(html).toContain(locale === 'zh' ? '模拟一笔' : 'Simulate call');
            expect(html).toContain('Seedance 2.0');
            expect(html).not.toMatch(/<a\b|<form\b|\/api\/|\/v1\/|GPT Image|提现|充值运营余额/);
            expect(onSimulate).not.toHaveBeenCalled();
        }
    });

    it('renders an empty dashboard and disables manual calls while busy', () => {
        const initial = simulateDemo({ ...session, manual: [] }, now);
        const html = renderToStaticMarkup(
            <PartnerDemoView
                ledger={initial}
                config={session.config}
                now={now}
                locale="zh"
                onSimulate={vi.fn()}
                busy
            />,
        );
        expect(html).toContain('所选时段暂无客户消费流水');
        expect(html).toContain('暂无消费流水');
        expect(html).toContain('¥100.00');
        expect(html).toMatch(/<button[^>]+disabled=""[^>]*><svg[^>]+lucide-play/);
    });
});
