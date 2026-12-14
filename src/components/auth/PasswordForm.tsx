'use client';

import { useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { FormError } from '@/components/ui/FormError';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { validNewPassword } from '@/lib/auth/password-policy';
import { useMessages } from '@/lib/i18n/client';
import { securityMessages } from '@/lib/i18n/messages/security';

type Props = { email: string } & (
    { signupId: string; hasPassword?: never } | { signupId?: never; hasPassword: boolean }
);

export function PasswordForm({ email, signupId, hasPassword }: Props) {
    const m = useMessages(securityMessages);
    const [saved, setSaved] = useState(false);
    const [error, setError] = useState<string>();
    const [busy, setBusy] = useState(false);
    const submitting = useRef(false);
    const changing = hasPassword || saved;
    const errors: Record<string, string> = {
        invalid_input: m.hint,
        mismatch: m.mismatch,
        wrong_password: m.wrongPassword,
        session_changed: m.changed,
        unauthorized: m.changed,
        reauth_required: m.verify,
        signup_expired: m.expired,
        signup_disabled: m.disabled,
        link_conflict: m.conflict,
    };

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (submitting.current) return;
        const form = event.currentTarget;
        const fields = new FormData(form);
        const newPassword = String(fields.get('newPassword'));
        const confirmPassword = String(fields.get('confirmPassword'));
        if (!validNewPassword(newPassword)) return setError('invalid_input');
        if (newPassword !== confirmPassword) return setError('mismatch');
        submitting.current = true;
        setBusy(true);
        setError(undefined);
        try {
            const res = await fetch(signupId ? '/api/auth/oauth/complete' : '/api/auth/password', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ...(signupId ? { signupId } : { email }),
                    currentPassword: changing ? fields.get('currentPassword') : undefined,
                    newPassword,
                    confirmPassword,
                }),
            });
            const result = await res.json();
            if (!res.ok || !result.ok) return setError(result.error ?? 'failure');
            form.reset();
            if (signupId) {
                window.location.replace('/dashboard');
                return;
            }
            setSaved(true);
        } catch {
            setError('failure');
        } finally {
            submitting.current = false;
            setBusy(false);
        }
    }
    return (
        <form method="post" className="space-y-5" onSubmit={submit}>
            <div className="space-y-2">
                <h2 className="text-lg font-semibold text-navy">{signupId ? m.signup : changing ? m.change : m.set}</h2>
                <p className="break-all text-sm font-medium text-navy">{email}</p>
                <input type="hidden" name="username" autoComplete="username" value={email} />
                {!changing && <p className="text-sm leading-6 text-muted-ink">{m.intro}</p>}
            </div>
            {changing && (
                <div className="space-y-1.5">
                    <Label htmlFor="current-password">{m.current}</Label>
                    <Input
                        id="current-password"
                        type="password"
                        name="currentPassword"
                        autoComplete="current-password"
                        required
                        maxLength={128}
                        disabled={busy}
                    />
                </div>
            )}
            <div className="space-y-1.5">
                <Label htmlFor="new-password">{m.password}</Label>
                <Input
                    id="new-password"
                    type="password"
                    name="newPassword"
                    autoComplete="new-password"
                    required
                    aria-describedby="password-hint"
                    disabled={busy}
                />
                <p className="text-xs leading-5 text-muted-ink" id="password-hint">
                    {m.hint}
                </p>
            </div>
            <div className="space-y-1.5">
                <Label htmlFor="confirm-password">{m.confirm}</Label>
                <Input
                    id="confirm-password"
                    type="password"
                    name="confirmPassword"
                    autoComplete="new-password"
                    required
                    disabled={busy}
                />
            </div>
            {error && <FormError severity="banner">{errors[error] ?? m.failure}</FormError>}
            {error === 'reauth_required' && (
                <Button block href="/settings/security">
                    {m.refresh}
                </Button>
            )}
            {saved && !error && !busy && (
                <p role="status" className="text-sm text-status-success-text">
                    {m.saved}
                </p>
            )}
            {!signupId && !saved && <p className="text-sm text-muted-ink">{m.notice}</p>}
            <Button type="submit" block loading={busy}>
                {signupId ? m.finish : m.save}
            </Button>
        </form>
    );
}
