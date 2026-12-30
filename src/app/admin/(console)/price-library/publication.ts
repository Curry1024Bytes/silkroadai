import type { Command, Overview } from '@/lib/price-library/schema';

export const endpoint = '/api/admin/price-library';

export type PublishResult =
    { status: 'published'; refreshed: boolean } | { status: 'rejected'; error: string } | { status: 'unknown' };

export async function publishReference(
    command: Extract<Command, { action: 'publish' }>,
    refresh: () => Promise<Overview | undefined>,
    onPublished: () => void,
): Promise<PublishResult> {
    try {
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(command),
            signal: AbortSignal.timeout(30000),
        });
        const body = await response.json();
        if (response.status >= 400 && response.status < 500 && typeof body?.error === 'string')
            return { status: 'rejected', error: body.error };
        if (!response.ok || body?.ok !== true) return { status: 'unknown' };
    } catch {
        // Losing a response does not imply that the transaction was rolled back.
        return { status: 'unknown' };
    }

    onPublished();
    // SWR may resolve with stale data rather than reject when revalidation fails.
    const latest = await refresh().catch(() => undefined);
    return { status: 'published', refreshed: !!latest && latest.version > command.version };
}
