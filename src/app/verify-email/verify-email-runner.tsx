'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { useMessages } from '@/lib/i18n/client';
import { authMessages } from '@/lib/i18n/messages/auth';

type Status =
    | { phase: 'ready' }
    | { phase: 'verifying' }
    | { phase: 'success'; activated: boolean }
    | { phase: 'failure'; reason: 'invalid_or_expired_token' | 'network' | 'email_already_registered' | 'unknown' };

/**
 * Do not consume verification tokens on page load: some mailbox security
 * scanners follow links automatically. Verification only happens after an
 * explicit click from the mailbox owner.
 */
export function VerifyEmailRunner({ token }: { token: string }) {
    const m = useMessages(authMessages).verifyRunner;
    const router = useRouter();
    const [status, setStatus] = useState<Status>({ phase: 'ready' });

    useEffect(() => {
        if (status.phase === 'success' && status.activated) router.replace('/dashboard');
    }, [router, status]);

    async function verifyEmail() {
        if (status.phase === 'verifying' || status.phase === 'success') return;
        setStatus({ phase: 'verifying' });
        try {
            const response = await fetch('/api/auth/verify-email', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ token }),
            });
            if (response.ok) {
                const data = await response.json().catch(() => ({}));
                setStatus({ phase: 'success', activated: data?.activated === true });
                return;
            }
            const data = await response.json().catch(() => ({}));
            const reason =
                data?.error === 'invalid_or_expired_token'
                    ? 'invalid_or_expired_token'
                    : data?.error === 'email_already_registered'
                      ? 'email_already_registered'
                      : 'unknown';
            setStatus({ phase: 'failure', reason });
        } catch {
            setStatus({ phase: 'failure', reason: 'network' });
        }
    }

    if (status.phase === 'ready' || status.phase === 'verifying') {
        return (
            <div className="space-y-3">
                <p className="m-0 text-sm leading-6 text-muted-ink">{status.phase === 'ready' ? m.ready : m.pending}</p>
                <Button type="button" onClick={verifyEmail} loading={status.phase === 'verifying'}>
                    {status.phase === 'verifying' ? m.pending : m.confirm}
                </Button>
            </div>
        );
    }

    if (status.phase === 'success') {
        return (
            <div className="space-y-3">
                <p className="m-0 text-sm text-status-success-text">{m.success}</p>
                {status.activated ? (
                    <p className="m-0 text-sm text-muted-ink">{m.goDashboard}</p>
                ) : (
                    <p className="m-0 text-sm">
                        <a href="/login" className="font-medium text-navy hover:text-brand-accent">
                            {m.goLogin}
                        </a>
                    </p>
                )}
            </div>
        );
    }

    const message =
        status.reason === 'invalid_or_expired_token'
            ? m.invalidToken
            : status.reason === 'email_already_registered'
              ? m.emailAlreadyRegistered
              : status.reason === 'network'
                ? m.networkError
                : m.failed;

    return (
        <div className="space-y-2">
            <p className="m-0 text-sm text-status-error-text">{message}</p>
            {status.reason !== 'email_already_registered' ? (
                <p className="m-0 text-xs text-minor-ink">{m.resendHint}</p>
            ) : (
                <a href="/login" className="text-sm font-medium text-navy hover:text-brand-accent">
                    {m.goLogin}
                </a>
            )}
            {status.reason === 'network' || status.reason === 'unknown' ? (
                <Button type="button" variant="secondary" size="sm" onClick={verifyEmail}>
                    {m.retry}
                </Button>
            ) : null}
        </div>
    );
}
