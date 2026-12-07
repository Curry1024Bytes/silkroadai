'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { intlLocale } from '@/lib/i18n';
import { useLocale, useMessages } from '@/lib/i18n/client';
import { provisioningMessages, type ProvisioningQueueStatus } from '@/lib/i18n/messages/provisioning';

export function CustomerProvisioningNotice({
    status,
    nextAttemptAt,
}: {
    status: ProvisioningQueueStatus;
    nextAttemptAt: string | null;
}) {
    const copy = useMessages(provisioningMessages);
    const locale = useLocale();
    const router = useRouter();
    const pending = status === 'queued' || status === 'running' || status === 'retry_wait';

    useEffect(() => {
        // The initial session read can precede the completed job transaction.
        if (status === 'completed') {
            router.refresh();
            return;
        }
        if (!pending) return;
        const timer = window.setInterval(() => router.refresh(), 5_000);
        return () => window.clearInterval(timer);
    }, [pending, status, router]);

    let body: string;
    switch (status) {
        case 'queued':
            body = copy.queued;
            break;
        case 'running':
            body = copy.running;
            break;
        case 'retry_wait': {
            const time = nextAttemptAt ? new Date(nextAttemptAt) : null;
            const retry =
                time && !Number.isNaN(time.getTime())
                    ? copy.retryAt(time.toLocaleString(intlLocale(locale), { timeZone: 'Asia/Shanghai' }))
                    : copy.retrySoon;
            body = `${copy.retryWait} ${retry}`;
            break;
        }
        case 'failed':
            body = copy.failed;
            break;
        case 'completed':
            body = copy.completedMissingLink;
            break;
        default:
            body = copy.unknown;
    }

    return (
        <section
            role="status"
            aria-live="polite"
            className="rounded-lg border border-status-warning-border bg-status-warning-bg px-4 py-3 text-sm text-status-warning-text"
        >
            <h2 className="m-0 text-sm font-semibold">{copy.heading}</h2>
            <p className="m-0 mt-1 leading-relaxed">{body}</p>
            {pending && <p className="m-0 mt-1 text-xs">{copy.autoRefresh}</p>}
        </section>
    );
}
