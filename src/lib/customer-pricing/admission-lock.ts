import 'server-only';

import { setMaxListeners } from 'node:events';
import type { Prisma } from '@prisma/client';
import { Pool } from 'pg';
import { getEnv } from '@/lib/config';

const LOCK = 'portal.customer-pricing-admission';

type Admission = {
    readers: number;
    lost: AbortController;
    unlock: Promise<() => Promise<void>>;
};

const globalState = globalThis as typeof globalThis & {
    customerPricingAdmission?: { pool: Pool; active?: Admission };
};

function state() {
    if (!globalState.customerPricingAdmission) {
        const pool = new Pool({
            connectionString: getEnv().DATABASE_URL,
            max: 1,
            connectionTimeoutMillis: 5_000,
            statement_timeout: 5_000,
            keepAlive: true,
        });
        pool.on('error', () => console.warn('[customer-pricing] Idle admission connection lost'));
        globalState.customerPricingAdmission = { pool };
    }
    return globalState.customerPricingAdmission;
}

/** Call from the publisher transaction before any remote price changes. */
export async function tryLockCustomerPricingPublication(tx: Prisma.TransactionClient): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${LOCK}, 0)) AS locked
    `;
    return row?.locked === true;
}

/** One session lock per Portal process protects overlapping admissions. Ordinary
 * DB work continues on Prisma connections while requests wait for new-api. */
export async function withCustomerPricingAdmissionLock<T>(work: (lost: AbortSignal) => Promise<T>): Promise<T> {
    const current = state();
    let active = current.active;
    if (!active) {
        const lost = new AbortController();
        setMaxListeners(0, lost.signal);
        const lock = async () => {
            const client = await current.pool.connect();
            const onError = () => {
                if (current.active?.lost === lost) current.active = undefined;
                lost.abort(new Error('Customer pricing admission connection lost'));
                client.release(true);
            };
            client.once('error', onError);
            let locked: boolean;
            try {
                const { rows } = await client.query<{ locked: boolean }>(
                    'SELECT pg_try_advisory_lock_shared(hashtextextended($1, 0)) AS locked',
                    [LOCK],
                );
                locked = rows[0]?.locked === true;
            } catch (error) {
                client.removeListener('error', onError);
                if (!lost.signal.aborted) client.release(true);
                throw error;
            }
            if (!locked) {
                client.removeListener('error', onError);
                client.release();
                throw new Error('Customer pricing publication is in progress');
            }
            return async () => {
                try {
                    if (lost.signal.aborted) return;
                    const { rows } = await client.query<{ unlocked: boolean }>(
                        'SELECT pg_advisory_unlock_shared(hashtextextended($1, 0)) AS unlocked',
                        [LOCK],
                    );
                    if (!rows[0]?.unlocked) throw new Error('Customer pricing admission lock was lost');
                    client.removeListener('error', onError);
                    client.release();
                } catch {
                    client.removeListener('error', onError);
                    if (!lost.signal.aborted) client.release(true);
                    console.warn('[customer-pricing] Admission lock connection discarded');
                }
            };
        };
        active = { readers: 0, lost, unlock: lock() };
        current.active = active;
    }
    active.readers++;
    try {
        await active.unlock;
        active.lost.signal.throwIfAborted();
        return await work(active.lost.signal);
    } finally {
        active.readers--;
        if (active.readers === 0) {
            if (current.active === active) current.active = undefined;
            const unlock = await active.unlock.catch(() => null);
            await unlock?.();
        }
    }
}
