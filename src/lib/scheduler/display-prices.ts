import 'server-only';
import { refresh } from '@/lib/price-library/store';

let timer: ReturnType<typeof setInterval> | undefined;
let running = false;
async function tick() {
    if (running) return;
    running = true;
    try {
        await refresh();
    } catch {
        console.warn('[display-prices] daily check deferred');
    } finally {
        running = false;
    }
}
export function startDisplayPriceScheduler() {
    if (timer || process.env.NODE_ENV !== 'production') return;
    timer = setInterval(() => void tick(), 3600000);
    timer.unref();
    void tick();
}
