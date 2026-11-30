'use client';

import { useEffect } from 'react';

const CHECK_INTERVAL_MS = 5_000;

/** Both payment fulfillment and staff activation become visible in the signed-in account. */
export function ActivationWatcher({ accountId }: { accountId: string }) {
    useEffect(() => {
        let stopped = false;
        let request: AbortController | undefined;
        const query = new URLSearchParams({ account: accountId });

        async function checkActivation() {
            if (stopped || request || document.visibilityState === 'hidden') return;
            const controller = new AbortController();
            request = controller;
            const timeout = window.setTimeout(() => controller.abort(), CHECK_INTERVAL_MS);
            try {
                const response = await fetch(`/api/portal/partner/onboarding-status?${query}`, {
                    credentials: 'same-origin',
                    cache: 'no-store',
                    signal: controller.signal,
                });
                if (!response.ok) return;
                const status = await response.json();
                if (!stopped && status.activated === true) {
                    stopped = true;
                    window.location.replace('/partner/onboarding');
                }
            } catch {
                // The next visible poll recovers from a temporary network failure.
            } finally {
                window.clearTimeout(timeout);
                request = undefined;
            }
        }

        void checkActivation();
        const timer = window.setInterval(checkActivation, CHECK_INTERVAL_MS);
        window.addEventListener('focus', checkActivation);
        document.addEventListener('visibilitychange', checkActivation);
        return () => {
            stopped = true;
            request?.abort();
            window.clearInterval(timer);
            window.removeEventListener('focus', checkActivation);
            document.removeEventListener('visibilitychange', checkActivation);
        };
    }, [accountId]);

    return null;
}
