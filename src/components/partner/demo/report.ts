import type { DemoEvent, DemoLedger } from '@/lib/partner/demo-types';
import { reportRange, type Period } from '@/lib/partner/report-period';
import { BIZ_TZ_OFFSET_MS, getBizDayStartUTC } from '@/lib/time/biz-day';

const hour = 3_600_000;
const day = 24 * hour;

function emptyTotals() {
    return { spend: 0, cost: 0, profit: 0, recharge: 0, calls: 0 };
}

function add(target: ReturnType<typeof emptyTotals>, event: DemoEvent) {
    target.spend += event.retail;
    target.cost += event.cost;
    target.profit += event.retail - event.cost;
    target.recharge += event.recharge;
    if (event.kind === 'consume' || event.kind === 'failed') target.calls++;
}

/** Keep counters in fen. Only convert to yuan at the boundary to the shared chart. */
export function overview(ledger: DemoLedger, period: Exclude<Period, 'custom'>, today: number) {
    const range = reportRange({ period }, 'week', new Date(today))!;
    const start = range.start?.getTime() ?? +getBizDayStartUTC(new Date(ledger.events[0]?.at ?? today));
    const end = range.end?.getTime() ?? today + day;
    const unit = end - start === day ? 'hour' : 'day';
    const step = unit === 'hour' ? hour : day;
    const ticks = new Map<number, ReturnType<typeof emptyTotals>>();
    const perCustomer = new Map(ledger.customers.map((customer) => [customer.id, emptyTotals()]));
    const total = emptyTotals();
    const entries: DemoEvent[] = [];
    const recharges: DemoEvent[] = [];
    for (const event of ledger.events) {
        if (event.at < start || event.at >= end) continue;
        add(total, event);
        add(perCustomer.get(event.customerId)!, event);
        if (event.kind === 'recharge') {
            recharges.push(event);
            continue;
        }
        entries.push(event);
        const tick = Math.floor((event.at - start) / step);
        if (!ticks.has(tick)) ticks.set(tick, emptyTotals());
        add(ticks.get(tick)!, event);
    }
    const customers = ledger.customers.map((person) => ({ ...person, ...perCustomer.get(person.id)! }));
    return {
        customers,
        total,
        entries: entries.reverse(),
        recharges: recharges.reverse(),
        trend(until: number) {
            const length = Math.max(0, Math.ceil((Math.min(end, until + 1) - start) / step));
            const points = Array.from({ length }, (_, index) => {
                const { spend, profit, cost } = ticks.get(index) ?? emptyTotals();
                const date = new Date(start + index * step + BIZ_TZ_OFFSET_MS).toISOString();
                const label = unit === 'day' ? date.slice(0, 10) : date.slice(11, 16);
                return { label, spend: spend / 100, profit: profit / 100, cost: cost / 100 };
            });
            return { unit, points } as const;
        },
    };
}

/** Only settled wholesale charges and refunds change the partner's simulated wallet. */
export function balanceHistory(ledger: DemoLedger) {
    let after = ledger.balance;
    const rows = [];
    for (let i = ledger.events.length - 1; i >= 0; i--) {
        const event = ledger.events[i];
        if (!event.cost) continue;
        rows.push({ id: event.id, event, after });
        after += event.cost;
    }
    return rows;
}
