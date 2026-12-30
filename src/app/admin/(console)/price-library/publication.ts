import type { Command, Edition, Overview } from '@/lib/price-library/schema';

export const endpoint = '/api/admin/price-library';
export const historyUrl = (slug: string) => `${endpoint}?history=${encodeURIComponent(slug)}`;

type Problem = 'network' | 'timeout' | 'response' | number;
export type PublishResult =
    | { status: 'published'; refreshed: boolean; verifiedRevision?: number }
    | { status: 'rejected'; error: string }
    | { status: 'changed' }
    | { status: 'unknown' | 'notFound'; problem: Problem };

export type Publication = {
    command: Extract<Command, { action: 'publish' }>;
    previousRevision: number;
    refresh: () => Promise<Overview | undefined>;
    onPublished: () => void;
};

async function receipt(
    { command, refresh, onPublished }: Publication,
    verifiedRevision?: number,
): Promise<PublishResult> {
    onPublished();
    // SWR may resolve with stale data rather than reject when revalidation fails.
    const latest = await refresh().catch(() => undefined);
    return { status: 'published', refreshed: !!latest && latest.version > command.version, verifiedRevision };
}

// Never use the cached history or an overview version bump as proof of this model's publication.
export async function checkPublication(draft: Publication, problem: Problem): Promise<PublishResult> {
    const { command, previousRevision } = draft;
    let current: Edition | undefined;
    try {
        const response = await fetch(historyUrl(command.slug), {
            method: 'GET',
            cache: 'no-store',
            signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) return { status: 'unknown', problem: response.status };
        const history = await response.json();
        if (
            !Array.isArray(history) ||
            (history.length && (!Number.isSafeInteger(history[0]?.revision) || history[0].revision < 1))
        )
            return { status: 'unknown', problem };
        current = history[0]; // newest first, including withdrawals
    } catch {
        return { status: 'unknown', problem };
    }
    if ((current?.revision ?? 0) === previousRevision) return { status: 'notFound', problem };
    if (!current || current.revision < previousRevision) return { status: 'unknown', problem };
    const rates = current.content?.rates;
    if (
        current.revision !== previousRevision + 1 ||
        current.active !== true ||
        current.action !== 'publish' ||
        current.content?.currency !== command.currency ||
        !rates ||
        Object.keys(rates).length !== Object.keys(command.rates).length ||
        !Object.entries(command.rates).every(([key, value]) => rates[key] === value)
    )
        return { status: 'changed' };
    return receipt(draft, current.revision);
}

export async function publishReference(
    draft: Publication,
    onChecking: () => void,
    retry = false,
): Promise<PublishResult> {
    let problem: Problem;
    try {
        // A user-initiated retry keeps the reviewed feed version. The server's atomic version
        // check lets only one submission commit, even if the first request is still in flight.
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(draft.command),
            signal: AbortSignal.timeout(30000),
        });
        const body = await response.json().catch(() => null);
        if (response.ok && body?.ok === true) return receipt(draft);
        if (response.status >= 400 && response.status < 500 && typeof body?.error === 'string') {
            if (!retry || response.status !== 409) return { status: 'rejected', error: body.error };
            // A delayed original request may have won the race. Verify before reporting failure.
        }
        problem = response.ok ? 'response' : response.status;
    } catch (error) {
        problem = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network';
    }
    onChecking();
    const result = await checkPublication(draft, problem);
    if (retry && problem === 409 && result.status === 'notFound') return { status: 'changed' };
    return result;
}
