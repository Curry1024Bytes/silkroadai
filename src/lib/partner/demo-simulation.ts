import { getBizDayStartUTC } from '@/lib/time/biz-day';
import type { DemoCustomer, DemoEvent, DemoLedger, DemoModel, DemoSession } from './demo-types';

const DAY = 86_400_000;
const MAX_LIVE_CALLS_PER_DAY = 3000;

export const demoModelNames: Record<DemoModel, string> = {
    text: 'GPT-5.5',
    image: 'GPT Image 2',
    video: 'Seedance 2.0',
};

// Sample charges in fen. Never resolve production catalog prices or customer IDs.
const sample = {
    text: { retail: 36, cost: 24 },
    image: { retail: 150, cost: 105 },
    video: { retail: 1000, cost: 600 },
};

function generator(seed: number) {
    let state = seed >>> 0;
    return (min: number, max: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return min + Math.floor((state / 4294967296) * (max - min + 1));
    };
}

function customerUuid(seed: number, index: number) {
    const random = generator(seed ^ Math.imul(index + 1, 0x9e3779b9) ^ 0x4f1bbcdc);
    const bytes = Array.from({ length: 16 }, () => random(0, 255));
    // RFC 4122 version 4 and RFC 9562 variant bits keep the generated value
    // recognizable as a UUID while remaining deterministic for the session.
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Replay from a small immutable session, so reloads and multiple tabs never multiply charges.
 * The replay bound is 30 full historical days, a partial day, then at most 3000 auto calls
 * per Beijing date. The streaming prefix must not depend on future pauses or the read time.
 */
export function simulateDemo(session: DemoSession, now: number): DemoLedger {
    const { config, startedAt, seed, pauses } = session;
    const until = Math.min(now, session.expiresAt - 1);
    const today = +getBizDayStartUTC(new Date(startedAt));
    const firstDay = today - config.historyDays * DAY;
    const first = config.historyDays ? firstDay : startedAt;
    const random = generator(seed);
    const customers: DemoCustomer[] = Array.from({ length: config.customers }, (_, i) => {
        const id = i + 1;
        const identity = customerUuid(seed, i);
        return {
            id,
            name: identity,
            email: identity,
            registeredAt: i === 0 ? first : random(first, startedAt),
            recharge: 0,
            balance: 0,
            spend: 0,
            cost: 0,
        };
    });
    const ledger: DemoLedger = { customers, events: [], balance: config.initialBalance * 100, cost: 0, spend: 0 };
    const byRegistration = [...customers].sort((a, b) => a.registeredAt - b.registeredAt);
    let registered = 0;

    function post(customer: DemoCustomer, event: Omit<DemoEvent, 'id' | 'customerId'>) {
        customer.balance += event.recharge - event.retail;
        customer.recharge += event.recharge;
        customer.spend += event.retail;
        customer.cost += event.cost;
        ledger.spend += event.retail;
        ledger.cost += event.cost;
        ledger.balance -= event.cost;
        ledger.events.push({ id: ledger.events.length + 1, customerId: customer.id, ...event });
    }

    function fund(customer: DemoCustomer, at: number, recharge: number) {
        post(customer, { at, kind: 'recharge', model: '', retail: 0, cost: 0, recharge });
    }

    function registerThrough(at: number) {
        while (registered < byRegistration.length && byRegistration[registered].registeredAt <= at) {
            const customer = byRegistration[registered++];
            fund(customer, customer.registeredAt, random(1, 10) * 10000);
        }
    }

    function call(customer: DemoCustomer, at: number, type: DemoModel, retail: number, auto: boolean, roll = 100) {
        const model = demoModelNames[type];
        const cost = Math.round((retail * sample[type].cost) / sample[type].retail);
        if (roll <= 2 || ledger.balance < cost || (!auto && customer.balance < retail)) {
            post(customer, { at, model, kind: 'failed', retail: 0, cost: 0, recharge: 0 });
            return;
        }
        if (customer.balance < retail) fund(customer, at, Math.ceil(retail / 10000) * 10000);
        post(customer, { at, model, kind: 'consume', retail, cost, recharge: 0 });
        if (roll === 3) post(customer, { at, model, kind: 'refund', retail: -retail, cost: -cost, recharge: 0 });
    }

    const average = config.models.reduce((sum, type) => sum + sample[type].retail, 0) / config.models.length;
    function automatic(at: number, remaining: number, slots: number) {
        registerThrough(at);
        const customer = byRegistration[random(0, registered - 1)];
        const type = config.models[random(0, config.models.length - 1)];
        // Scale sample usage to the configured daily volume; close out the remaining fen on the last slot.
        const weight = sample[type].retail / average;
        const charge = Math.round(((remaining * weight) / slots) * (random(60, 140) / 100));
        const retail = slots <= 1 ? remaining : Math.max(1, Math.min(charge, Math.ceil(remaining / 2)));
        call(customer, at, type, retail, true, slots <= 1 ? 100 : random(1, 100));
    }

    const daily = generator(seed ^ 0x927a7f91);
    let target = 0;
    let dayStartSpend = 0;
    for (let day = firstDay; day <= today; day += DAY) {
        dayStartSpend = ledger.spend;
        target = daily(config.dailyMin, config.dailyMax) * 100;
        const length = config.historyDays ? Math.min(DAY, startedAt - day) : 0;
        const count = Math.ceil((random(80, 160) * length) / DAY);
        const budget = Math.floor((target * length) / DAY);
        for (let i = 0; i < count; i++) {
            const remaining = budget - (ledger.spend - dayStartSpend);
            if (remaining <= 0 || !ledger.balance) break;
            const at = day + Math.floor(((i + random(0, 99) / 100) * length) / count);
            automatic(at, remaining, count - i);
        }
    }
    registerThrough(startedAt);

    const manual = session.manual.slice().sort((a, b) => a.at - b.at);
    let nextManual = 0;
    function manualThrough(at: number) {
        while (nextManual < manual.length && manual[nextManual].at <= at) {
            const action = manual[nextManual++];
            const customer = customers[action.customerId - 1];
            if (action.at < startedAt || !customer || !config.models.includes(action.model)) continue;
            call(customer, action.at, action.model, sample[action.model].retail, false);
        }
    }

    // Stop the simulation clock for each pause. Resume consumes only the remaining delay.
    let pauseIndex = 0;
    let at = startedAt;
    let dayEnd = today + DAY;
    let liveCalls = 0;
    let pausedMs = 0;
    const meanDelay = (config.intervalMin + config.intervalMax) * 500;
    while (at < until && ledger.balance > 0) {
        at += random(config.intervalMin, config.intervalMax) * 1000;
        const previousPause = pauseIndex;
        while (pauseIndex < pauses.length && pauses[pauseIndex].start < at) {
            const { start, end } = pauses[pauseIndex++];
            at += (end ?? session.expiresAt) - start;
        }
        if (at > until) break;
        while (at >= dayEnd) {
            manualThrough(dayEnd - 1);
            dayStartSpend = ledger.spend;
            dayEnd += DAY;
            target = daily(config.dailyMin, config.dailyMax) * 100;
            liveCalls = 0;
            pausedMs = 0;
        }
        // Only prorate after crossing the pause. A future pause must not change past charges.
        const dayStart = Math.max(first, dayEnd - DAY);
        for (let i = previousPause; i < pauseIndex; i++) {
            const pause = pauses[i];
            pausedMs += Math.max(0, (pause.end ?? session.expiresAt) - Math.max(dayStart, pause.start));
        }
        manualThrough(at - 1);
        const budget = target - Math.floor((target * pausedMs) / (dayEnd - dayStart));
        const remaining = budget - (ledger.spend - dayStartSpend);
        if (remaining > 0 && liveCalls < MAX_LIVE_CALLS_PER_DAY) {
            const expected = dayEnd - at <= config.intervalMax * 1000 ? 1 : Math.ceil((dayEnd - at) / meanDelay);
            const slots = Math.min(MAX_LIVE_CALLS_PER_DAY - liveCalls, expected);
            automatic(at, remaining, slots);
            liveCalls++;
        }
    }
    manualThrough(until);
    return ledger;
}
