import 'server-only';
import { Pool } from 'pg';
import type { MarginEvent, MarginTask } from './actual-margin';

let pool: Pool | undefined;

export class MarginSourceError extends Error {
    constructor(public readonly reason: 'source_missing' | 'range_too_large' | 'source_unavailable') {
        super(reason);
    }
}

const EVENT_LIMIT = 80_000;

export async function loadMarginEvents(
    userIds: number[],
    start: number,
    end: number,
    monitorIds: number[],
    fullUsageFrom = start,
) {
    const url = process.env.NEWAPI_MARGIN_DATABASE_URL;
    if (!url) throw new MarginSourceError('source_missing');
    pool ??= new Pool({
        connectionString: url,
        max: 2,
        connectionTimeoutMillis: 5_000,
        statement_timeout: 12_000,
        options: '-c default_transaction_read_only=on',
    });
    if (!userIds.length) return { events: [], tasks: [] };
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const events = (
            await client.query<MarginEvent>(
                `SELECT * FROM portal_margin.charge_events
                 WHERE created_at >= $1 AND created_at < $2 AND user_id = ANY($3::bigint[])
                   AND NOT (is_quality_round AND user_id = ANY($4::bigint[]))
                   AND (created_at >= $6 OR task_id IS NOT NULL)
                 ORDER BY id LIMIT $5`,
                [start, end, userIds, monitorIds, EVENT_LIMIT + 1, fullUsageFrom],
            )
        ).rows;
        if (events.length > EVENT_LIMIT) throw new MarginSourceError('range_too_large');
        // A task can finish on a different day with no extra charge that day.
        const taskIds = new Set(events.flatMap((event) => (event.task_id ? [event.task_id] : [])));
        const finished = await client.query<{ task_id: string }>(
            'SELECT task_id FROM portal_margin.task_refs WHERE finish_time >= $1 AND finish_time < $2 AND user_id = ANY($3::bigint[])',
            [start, end, userIds],
        );
        for (const task of finished.rows) taskIds.add(task.task_id);
        const tasks: MarginTask[] = [];
        if (taskIds.size) {
            const result = await client.query<MarginTask>(
                `WITH spans AS (
                    SELECT user_id, task_id, channel_id, min(created_at) AS first_charge_at, max(created_at) AS last_charge_at
                    FROM portal_margin.charge_events
                    WHERE task_id = ANY($1::text[]) AND user_id = ANY($2::bigint[]) AND type IN (2, 6)
                    GROUP BY user_id, task_id, channel_id
                )
                SELECT t.*, s.first_charge_at, s.last_charge_at, true AS lifecycle_loaded
                FROM portal_margin.task_refs t JOIN spans s USING (user_id, task_id, channel_id)
                WHERE t.task_id = ANY($1::text[]) AND t.user_id = ANY($2::bigint[])`,
                [[...taskIds], userIds],
            );
            if (result.rows.length > EVENT_LIMIT) throw new MarginSourceError('range_too_large');
            tasks.push(...result.rows);
            const earlier = tasks.filter(
                (task) =>
                    Number(task.first_charge_at) < start &&
                    Math.max(Number(task.finish_time), Number(task.last_charge_at)) >= start &&
                    Math.max(Number(task.finish_time), Number(task.last_charge_at)) < end,
            );
            if (earlier.length) {
                const previous = await client.query<MarginEvent>(
                    `SELECT * FROM portal_margin.charge_events
                    WHERE task_id = ANY($1::text[]) AND user_id = ANY($2::bigint[]) AND created_at < $3
                      AND NOT (is_quality_round AND user_id = ANY($4::bigint[]))
                    ORDER BY id LIMIT $5`,
                    [earlier.map((task) => task.task_id), userIds, start, monitorIds, EVENT_LIMIT + 1 - events.length],
                );
                if (events.length + previous.rows.length > EVENT_LIMIT) throw new MarginSourceError('range_too_large');
                events.unshift(...previous.rows);
            }
        }
        await client.query('COMMIT');
        return { events, tasks };
    } catch (error) {
        await client?.query('ROLLBACK').catch(() => {});
        if (error instanceof MarginSourceError) throw error;
        throw new MarginSourceError('source_unavailable');
    } finally {
        client?.release();
    }
}
