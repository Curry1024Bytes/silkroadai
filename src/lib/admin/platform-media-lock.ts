import 'server-only';

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Prisma } from '@prisma/client';
import { Client } from 'pg';
import { getEnv } from '@/lib/config';

const LOCK = 'portal.platform-media-publication';
const publication = new AsyncLocalStorage<{ lost: boolean; gates: Map<string, number> }>();

export function platformMediaPublicationContext() {
    return publication.getStore();
}

/** Other catalogue/partner price writers must wait until the durable partner gates
 * and all remote formula changes from a classified publication have been reconciled. */
export async function platformMediaWriterAvailable(tx: Prisma.TransactionClient) {
    const context = publication.getStore();
    if (context) return !context.lost;
    const [row] = await tx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock_shared(hashtextextended(${LOCK}, 0)) AS locked
    `;
    return row?.locked === true;
}

export async function withPlatformMediaPublication<T>(work: () => Promise<T>, onBusy: () => Error): Promise<T> {
    const current = publication.getStore();
    if (current) {
        if (current.lost) throw onBusy();
        return work();
    }
    const client = new Client({
        connectionString: getEnv().DATABASE_URL,
        connectionTimeoutMillis: 5000,
        statement_timeout: 5000,
    });
    const context = { lost: false, gates: new Map<string, number>() };
    client.on('error', () => {
        context.lost = true;
    });
    try {
        await client.connect();
        const { rows } = await client.query<{ locked: boolean }>(
            'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
            [LOCK],
        );
        if (!rows[0]?.locked) throw onBusy();
        return await publication.run(context, work);
    } finally {
        context.lost = true;
        await client.end().catch(() => undefined);
    }
}
