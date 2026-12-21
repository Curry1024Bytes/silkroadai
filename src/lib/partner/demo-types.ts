export type DemoModel = 'text' | 'image' | 'video';
export type DemoStatus = 'off' | 'running' | 'paused' | 'expired';

// Configuration amounts in whole yuan. Simulation amounts in integer fen. Times are epoch ms.
export interface DemoConfig {
    customers: number;
    initialBalance: number;
    historyDays: number;
    dailyMin: number;
    dailyMax: number;
    intervalMin: number;
    intervalMax: number;
    models: DemoModel[];
    durationDays: number;
}
export const defaultDemoConfig: DemoConfig = {
    customers: 100,
    initialBalance: 50000,
    historyDays: 30,
    dailyMin: 500,
    dailyMax: 2000,
    intervalMin: 5,
    intervalMax: 60,
    models: ['text', 'image', 'video'],
    durationDays: 7,
};
export interface DemoSession {
    config: DemoConfig;
    seed: number;
    startedAt: number;
    expiresAt: number;
    pauses: { start: number; end: number | null }[];
    manual: { at: number; customerId: number; model: DemoModel }[];
}
export interface DemoInfo {
    revision: number;
    status: DemoStatus;
    session: DemoSession | null;
    now: number;
}
export type DemoAction =
    | { action: 'configure'; config: DemoConfig; revision: number }
    | { action: 'manual'; revision: number; seed: number; customerId: number; model: DemoModel }
    | { action: 'pause' | 'resume' | 'reset' | 'disable'; revision: number };
export interface DemoCustomer {
    id: number;
    name: string;
    email: string;
    registeredAt: number;
    balance: number;
    recharge: number;
    spend: number;
    cost: number;
}
export interface DemoEvent {
    id: number;
    at: number;
    customerId: number;
    kind: 'consume' | 'refund' | 'failed' | 'recharge';
    model: string;
    retail: number;
    cost: number;
    recharge: number;
}
export interface DemoLedger {
    // Events in chronological order. Refund retail and cost are negative.
    customers: DemoCustomer[];
    events: DemoEvent[];
    balance: number;
    spend: number;
    cost: number;
}

export type DemoTab = 'dashboard' | 'customers' | 'earnings' | 'wallet';
