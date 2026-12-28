'use client';

import { useState } from 'react';
import { LogIn } from 'lucide-react';
import { OAuthButtons } from '@/components/auth/OAuthButtons';
import { useLoginChallenge, type LoginChallengeProps } from '@/components/auth/useLoginChallenge';
import { Button } from '@/components/ui/Button';
import { FormError } from '@/components/ui/FormError';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { useMessages } from '@/lib/i18n/client';
import { authMessages } from '@/lib/i18n/messages/auth';

export function LoginForm({
    next,
    allowOAuth = true,
    ...verification
}: { next: string; allowOAuth?: boolean } & LoginChallengeProps) {
    const m = useMessages(authMessages).loginForm;
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [requiresVerification, setRequiresVerification] = useState(false);
    const [resendingVerification, setResendingVerification] = useState(false);
    const [verificationResent, setVerificationResent] = useState(false);
    const challenge = useLoginChallenge(verification);

    async function handleSubmit(e: React.FormEvent) {
        e.preventDefault();
        if (submitting || !challenge.ready) return;
        setSubmitting(true);
        setError(null);
        setRequiresVerification(false);
        setVerificationResent(false);
        try {
            const r = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({
                    email,
                    password,
                    ...challenge.fields,
                }),
            });
            if (r.ok) {
                window.location.href = next;
                return;
            }
            const data = await r.json().catch(() => ({}));
            challenge.reset();
            const challengeError = challenge.errorMessage(data?.error);
            if (challengeError) {
                setError(challengeError);
                setSubmitting(false);
                return;
            }
            if (data?.error === 'email_not_verified') {
                setRequiresVerification(true);
                setError(
                    data.delivery === 'failed'
                        ? m.deliveryFailed
                        : data.delivery === 'rate_limited'
                          ? m.rateLimited
                          : m.emailNotVerified,
                );
                setSubmitting(false);
                return;
            }
            // /api/auth/login returns 401 'invalid_credentials' for both
            // wrong-password and unknown-email (timing defense). Don't try
            // to be more specific than the server is willing to be.
            setError(
                typeof data?.error === 'string'
                    ? data.error === 'invalid_credentials'
                        ? m.invalidCredentials
                        : data.error === 'invalid_input'
                          ? m.invalidInput
                          : m.failedWithCode(data.error)
                    : m.failedWithStatus(r.status),
            );
            setSubmitting(false);
        } catch (err) {
            challenge.reset();
            setError(err instanceof Error ? err.message : m.networkError);
            setSubmitting(false);
        }
    }

    async function resendVerification() {
        if (!requiresVerification || resendingVerification) return;
        setResendingVerification(true);
        setVerificationResent(false);
        try {
            const response = await fetch('/api/auth/resend-verification', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ email }),
            });
            if (response.ok) {
                setVerificationResent(true);
                setError(null);
            } else setError(m.failedWithStatus(response.status));
        } catch {
            setError(m.networkError);
        } finally {
            setResendingVerification(false);
        }
    }

    return (
        <div>
            <form onSubmit={handleSubmit} className="space-y-5">
                <div>
                    <Label htmlFor="login-email">{m.email}</Label>
                    <Input
                        id="login-email"
                        type="email"
                        autoComplete="email"
                        required
                        value={email}
                        onChange={(e) => {
                            setEmail(e.target.value);
                            setRequiresVerification(false);
                            setError(null);
                        }}
                        error={!!error}
                    />
                </div>
                <div>
                    <Label htmlFor="login-password">{m.password}</Label>
                    <Input
                        id="login-password"
                        type="password"
                        autoComplete="current-password"
                        required
                        minLength={1}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        error={!!error}
                    />
                    <div className="mt-2 text-right">
                        <a
                            href="/forgot-password"
                            className="text-xs font-medium text-muted-ink no-underline transition-colors hover:text-brand-accent"
                        >
                            {m.forgotPassword}
                        </a>
                    </div>
                </div>
                {challenge.widget}
                <FormError>{error}</FormError>
                {requiresVerification ? (
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                        <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={resendVerification}
                            loading={resendingVerification}
                        >
                            {resendingVerification ? m.resendingVerification : m.resendVerification}
                        </Button>
                        {verificationResent ? (
                            <span className="text-status-success-text">{m.verificationResent}</span>
                        ) : null}
                    </div>
                ) : null}
                <Button
                    type="submit"
                    block
                    loading={submitting}
                    disabled={submitting || !email || !password || !challenge.ready}
                >
                    {!submitting ? <LogIn size={17} strokeWidth={1.8} aria-hidden="true" /> : null}
                    {submitting ? m.submitting : m.submit}
                </Button>
            </form>

            {allowOAuth && <OAuthButtons />}

            <p className="m-0 mt-7 text-center text-sm text-minor-ink">
                {m.noAccount}{' '}
                <a
                    href="/portal/register"
                    className="font-semibold text-brand-accent no-underline transition-colors hover:text-brand-accent-strong"
                >
                    {m.createAccount}
                </a>
            </p>
        </div>
    );
}
