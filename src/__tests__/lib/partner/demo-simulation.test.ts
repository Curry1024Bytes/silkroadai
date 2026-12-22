import { describe, expect, it } from 'vitest';
import { simulateDemo, demoModelNames } from '@/lib/partner/demo-simulation';
import { defaultDemoConfig, type DemoConfig, type DemoSession } from '@/lib/partner/demo-types';
import { toBizDateStr } from '@/lib/time/biz-day';

const start = Date.parse('2026-12-21T16:07:03+08:00');
const DAY = 86_400_000;
function session(config: Partial<DemoConfig> = {}): DemoSession {
    return {
        config: { ...defaultDemoConfig, historyDays: 0, customers: 3, intervalMin: 5, intervalMax: 5, ...config },
        seed: 1203,
        startedAt: start,
        expiresAt: start + 7 * DAY,
        pauses: [],
        manual: [],
    };
}

describe('partner demo ledger', () => {
    it('assigns unique seed-based UUID customer identities that stay stable across refreshes', () => {
        const s = session({ customers: 20 });
        const first = simulateDemo(s, start).customers.map((customer) => customer.name);
        const second = simulateDemo(s, start + DAY).customers.map((customer) => customer.name);

        expect(first).toEqual(second);
        expect(new Set(first).size).toBe(first.length);
        expect(first).toEqual(
            expect.arrayContaining([
                expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
            ]),
        );
        expect(simulateDemo({ ...s, seed: 31 }, start).customers.map((customer) => customer.name)).not.toEqual(first);
    });

    it('replays the same prefix on refresh and across tabs, without mutating the session', () => {
        const s = session(defaultDemoConfig);
        const original = structuredClone(s);
        const a = simulateDemo(s, start);
        const b = simulateDemo(s, start + 3600_000);
        expect(a.events).toEqual(b.events.slice(0, a.events.length));
        expect(a).toEqual(simulateDemo(s, start));
        expect(s).toEqual(original);
        expect(simulateDemo({ ...s, seed: 31 }, start).spend).not.toBe(a.spend);
    });

    it('keeps both balances and net amounts in sync for every event, including failures and refunds', () => {
        const s = session(defaultDemoConfig);
        const { events, customers, balance, cost, spend } = simulateDemo(s, start);
        const balances = customers.map(() => 0);
        let wallet = s.config.initialBalance * 100;
        let last = 0;
        let retail = 0;
        const kinds = new Set<string>();
        for (const [i, event] of events.entries()) {
            const j = event.customerId - 1;
            expect(event.at).toBeGreaterThanOrEqual(Math.max(last, customers[j].registeredAt));
            expect(event.id).toBe(i + 1);
            last = event.at;
            kinds.add(event.kind);
            if (event.kind === 'refund') {
                const previous = events[i - 1];
                expect(previous).toMatchObject({
                    kind: 'consume',
                    customerId: event.customerId,
                    model: event.model,
                    retail: -event.retail,
                    cost: -event.cost,
                });
            }
            if (event.kind === 'failed') expect(event).toMatchObject({ retail: 0, cost: 0, recharge: 0 });
            balances[j] += event.recharge - event.retail;
            wallet -= event.cost;
            retail += event.retail;
            expect(Number.isSafeInteger(wallet) && wallet >= 0).toBe(true);
            expect(Number.isSafeInteger(balances[j]) && balances[j] >= 0).toBe(true);
        }
        expect(kinds).toEqual(new Set(['recharge', 'consume', 'refund', 'failed']));
        expect(balance).toBe(wallet);
        expect(retail).toBe(spend);
        expect(cost + balance).toBe(s.config.initialBalance * 100);
        expect(customers.map((c) => c.balance)).toEqual(balances);
        expect(customers.reduce((a, c) => a + c.spend, 0)).toBe(spend);
        expect(customers.reduce((a, c) => a + c.cost, 0)).toBe(cost);
        expect(customers.every((c) => c.balance + c.spend === c.recharge && c.email === c.name)).toBe(true);
    });

    it('uses complete Beijing days, proportional opening day, allowed models, and a bounded daily target', () => {
        const s = session({ historyDays: 3, dailyMin: 150, dailyMax: 150, models: ['image'] });
        const { events } = simulateDemo(s, start);
        const totals: Record<string, number> = {};
        for (const e of events) {
            const day = toBizDateStr(new Date(e.at));
            totals[day] = (totals[day] ?? 0) + e.retail;
            if (e.kind !== 'recharge') expect(e.model).toBe(demoModelNames.image);
        }
        expect(totals).toEqual({
            '2026-12-18': 15000,
            '2026-12-19': 15000,
            '2026-12-20': 15000,
            '2026-12-21': Math.floor((15000 * (16 * 3600 + 7 * 60 + 3)) / 86400),
        });
    });

    it('creates a stable long-tail customer and call-size distribution', () => {
        const s = session({ customers: 240, historyDays: 7, dailyMin: 1200, dailyMax: 1200 });
        const ledger = simulateDemo(s, start);
        const active = ledger.customers.filter((customer) => customer.spend > 0).sort((a, b) => a.spend - b.spend);
        const median = active[Math.floor(active.length / 2)]!.spend;
        const consumes = ledger.events.filter((event) => event.kind === 'consume');
        const recharges = ledger.events.filter((event) => event.kind === 'recharge');
        const margins = active.map((customer) => (customer.spend - customer.cost) / customer.spend);

        expect(active.length).toBeLessThan(ledger.customers.length * 0.9);
        expect(active.at(-1)!.spend).toBeGreaterThan(median * 2);
        expect(Math.max(...margins) - Math.min(...margins)).toBeGreaterThan(0.02);
        expect(new Set(consumes.map((event) => event.retail)).size).toBeGreaterThan(50);
        expect(recharges.some((event) => event.recharge % 10_000 !== 0)).toBe(true);
    });

    it('accepts a manual charge while paused, excludes future entries and rejects disabled models', () => {
        const s = session({ models: ['video', 'text'] });
        s.pauses = [{ start, end: null }];
        s.manual = [
            { at: start + 300, customerId: 2, model: 'video' },
            { at: start + 300, customerId: 2, model: 'image' },
            { at: start + 500, customerId: 2, model: 'text' },
        ];
        const before = simulateDemo(s, start);
        const after = simulateDemo(s, start + 300);
        expect(after.balance).toBe(before.balance - 600);
        expect(after.customers[1].balance).toBe(before.customers[1].balance - 1000);
        expect(after.spend - after.cost).toBe(400);
        expect(after.events.slice(before.events.length)).toEqual([
            expect.objectContaining({
                at: start + 300,
                customerId: 2,
                kind: 'consume',
                model: 'Seedance 2.0',
                retail: 1000,
                cost: 600,
            }),
        ]);
        expect(simulateDemo(s, start + DAY).spend).toBe(1036);
    });

    it('rejects manual calls when either budget is insufficient without issuing automatic top-ups', () => {
        const s = session({ customers: 1, initialBalance: 1 });
        s.manual = [{ at: start, customerId: 1, model: 'video' }];
        expect(simulateDemo(s, start)).toMatchObject({ balance: 100, cost: 0, spend: 0 });
        s.config.initialBalance = 5000;
        s.manual = Array.from({ length: 101 }, () => ({ at: start, customerId: 1, model: 'video' }));
        const ledger = simulateDemo(s, start);
        expect(ledger.customers[0].balance).toBeLessThan(1000);
        expect(ledger.events.at(-1)).toMatchObject({ kind: 'failed', retail: 0, cost: 0 });
        expect(ledger.events.filter((e) => e.kind === 'recharge')).toHaveLength(1);
    });

    it('freezes through midnight, resumes after the remaining interval, and stops at expiry', () => {
        const s = session();
        const end = start + DAY;
        s.pauses = [{ start: start + 7000, end: null }];
        const frozen = simulateDemo(s, start + 7000);
        expect(frozen.events.slice(3).map((e) => e.at)).toEqual([start + 5000]);
        expect(simulateDemo(s, end)).toEqual(frozen);
        s.pauses[0].end = end;
        expect(simulateDemo(s, end + 2999)).toEqual(frozen);
        expect(simulateDemo(s, end + 3000).events.at(-1)?.at).toBe(end + 3000);
        s.expiresAt = end + 8000;
        expect(simulateDemo(s, end + DAY)).toEqual(simulateDemo(s, end + 3000));
    });

    it('caps live calls even at the shortest interval and hits the daily target with sufficient funds', () => {
        const s = session({ dailyMin: 1000, dailyMax: 1000 });
        const day = simulateDemo(s, start + 7 * 3_600_000);
        expect(day.events.filter((e) => e.kind === 'consume' || e.kind === 'failed')).toHaveLength(3000);
        expect(day.spend).toBe(100_000);
    });

    it('keeps the pre-pause ledger intact and does not retroactively consume a day of paused volume', () => {
        const s = session({ dailyMin: 1000, dailyMax: 1000, intervalMin: 60, intervalMax: 60 });
        const stop = start + 60 * 60_000;
        const before = simulateDemo(s, stop);
        const resume = start + 7 * 60 * 60_000;
        s.pauses = [{ start: stop, end: resume }];
        const later = simulateDemo(s, start + 7.85 * 60 * 60_000);
        expect(later.events.slice(0, before.events.length)).toEqual(before.events);
        expect(later.spend).toBeGreaterThan(before.spend);
        expect(later.spend).toBeLessThan(30000);
    });

    it('orders manual entries at the same time after the scheduled call and keeps the next Beijing day independent', () => {
        const s = session({ dailyMin: 1000, dailyMax: 1000, intervalMin: 60, intervalMax: 60 });
        const midnight = Date.parse('2026-12-22T00:00:00+08:00');
        s.manual = [
            { at: start + 60_000, customerId: 2, model: 'video' },
            { at: midnight - 1, customerId: 1, model: 'text' },
            { at: midnight, customerId: 2, model: 'image' },
        ];
        const atFirst = simulateDemo(s, start + 60_000);
        expect(atFirst.events.at(-2)?.at).toBe(start + 60_000);
        expect(atFirst.events.at(-1)).toMatchObject({ retail: 1000, cost: 600 });
        const before = simulateDemo(s, midnight - 1);
        const after = simulateDemo(s, midnight + DAY - 1);
        expect(after.events.slice(0, before.events.length)).toEqual(before.events);
        expect(after.spend - before.spend).toBe(100_000);
    });
});
