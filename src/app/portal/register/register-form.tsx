'use client';

import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { FormError } from '@/components/ui/FormError';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { TurnstileWidget } from '@/components/auth/TurnstileWidget';
import { useMessages } from '@/lib/i18n/client';
import { authMessages } from '@/lib/i18n/messages/auth';

/**
 * /portal/register form (W7 D4 + fix/invite-landing).
 *
 * Fields:
 *   email         — required
 *   password      — required, min 8 chars (server enforces; we surface
 *                   the constraint in the label)
 *   confirm       — client-side equality check; never sent to backend
 *   invite_code   — optional, max 64 chars. Empty/whitespace = no code.
 *                   Backend validates: tries Reseller code (PR-U1) first,
 *                   falls back to env INVITE_CODES allow-list (W7 D4).
 *                   Invalid surfaces as `invalid_invite_code` 400 → inline hint.
 *   tos           — required checkbox; client-side gate on submit
 *
 * Prefill (fix/invite-landing):
 *   - Read `?invite=` from URL query
 *   - Fall back to sessionStorage `pendingInviteCode` (set by the root
 *     `/` page bridge when older `/?invite=X` style links land there)
 *   - Show "已自动填入推荐码" muted hint when prefill triggered, so the
 *     user sees the code came from the link, not from them
 *   - Field stays editable — user can clear / change without friction
 *   - On successful registration the sessionStorage key is cleared
 *
 * A successful response creates only a short-lived pending registration.
 * The customer account and new-api provisioning job are created only after
 * the email verification link is opened.
 */
const SESSION_STORAGE_KEY = 'pendingInviteCode';

/** Fire-and-forget analytics call. Failures are silent — analytics must
 *  never block the register flow. */
function fireAnalytics(eventType: string, properties: Record<string, unknown> = {}): void {
    void fetch('/api/portal/analytics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event_type: eventType, properties }),
        credentials: 'same-origin',
    }).catch(() => {
        /* best-effort */
    });
}

export function RegisterForm({
    turnstileSiteKey = '',
    requiresHumanVerification = false,
}: {
    turnstileSiteKey?: string;
    requiresHumanVerification?: boolean;
}) {
    const m = useMessages(authMessages).registerForm;
    // `useSearchParams` returns null in test envs that render this form
    // without a NextRouter context (e.g. auth-handoff-link.test.tsx
    // SSR-renders without next/navigation mocked). Defensive optional
    // chaining keeps production behavior + lets unrelated tests render.
    const searchParams = useSearchParams();
    const queryInvite = searchParams?.get('invite')?.trim() ?? '';

    // Prefill source: URL ?invite= > sessionStorage > empty. Computed once
    // on mount via lazy useState initializer so subsequent re-renders don't
    // re-read sessionStorage (which a user-driven edit would otherwise
    // clobber back).
    const [inviteCode, setInviteCode] = useState<string>(() => {
        if (queryInvite) return queryInvite;
        if (typeof window === 'undefined') return '';
        try {
            return window.sessionStorage.getItem(SESSION_STORAGE_KEY)?.trim() ?? '';
        } catch {
            return '';
        }
    });
    // Track whether the current value came from prefill so we can show
    // the "已自动填入推荐码" hint. Flips off if the user edits the field
    // (transparency — once they touch it, we stop labelling it).
    const [prefilled, setPrefilled] = useState<boolean>(() => {
        if (queryInvite) return true;
        if (typeof window === 'undefined') return false;
        try {
            return !!window.sessionStorage.getItem(SESSION_STORAGE_KEY)?.trim();
        } catch {
            return false;
        }
    });

    // Fire `reseller_invite_link_landed` once when we land with a query
    // invite. Best-effort; failure is silent.
    useEffect(() => {
        if (!queryInvite) return;
        fireAnalytics('reseller_invite_link_landed', { code: queryInvite });
    }, [queryInvite]);

    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [confirm, setConfirm] = useState('');
    const [tosAccepted, setTosAccepted] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [inviteError, setInviteError] = useState<string | null>(null);
    const [humanToken, setHumanToken] = useState('');
    const [challengeVersion, setChallengeVersion] = useState(0);
    const [verificationEmail, setVerificationEmail] = useState<string | null>(null);
    const [resending, setResending] = useState(false);
    const [resendDone, setResendDone] = useState(false);

    const passwordsMatch = password.length === 0 || password === confirm;
    const passwordLongEnough = password.length === 0 || password.length >= 8;
    const formValid =
        email.length > 0 &&
        password.length >= 8 &&
        passwordsMatch &&
        tosAccepted &&
        (!requiresHumanVerification || (!!turnstileSiteKey && !!humanToken)) &&
        !submitting;

    async function handleSubmit(e: React.FormEvent) {
        e.preventDefault();
        if (!formValid) return;
        setSubmitting(true);
        setError(null);
        setInviteError(null);
        try {
            const trimmedCode = inviteCode.trim();
            const r = await fetch('/api/auth/register', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({
                    email,
                    password,
                    ...(trimmedCode ? { invite_code: trimmedCode } : {}),
                    ...(requiresHumanVerification ? { human_token: humanToken } : {}),
                }),
            });
            if (r.ok) {
                // fix/invite-landing: clear the bridge so a fresh session
                // doesn't re-pickup a stale code on the next register attempt.
                try {
                    window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
                } catch {
                    /* sessionStorage may be unavailable (Safari private mode);
                     *  not fatal — the code was already consumed by the
                     *  successful register call. */
                }
                setPassword('');
                setConfirm('');
                setVerificationEmail(email.trim().toLowerCase());
                return;
            }
            const data = await r.json().catch(() => ({}));
            const code = typeof data?.error === 'string' ? data.error : `register_${r.status}`;
            // Targeted invite-code hint so the user can clear that field
            // and resubmit the rest as-is.
            if (code === 'invalid_invite_code') {
                setInviteError(typeof data?.message === 'string' ? data.message : m.inviteInvalid);
            } else if (code === 'email_already_registered') {
                setError(m.emailTaken);
            } else if (code === 'verification_delivery_failed') {
                setError(m.deliveryFailed);
            } else if (code === 'registration_pending_conflict') {
                setError(m.pendingConflict);
            } else if (code === 'validation_failed') {
                setError(m.validationFailed);
            } else if (code === 'human_verification_failed') {
                setError(m.humanVerificationFailed);
            } else if (code === 'human_verification_unavailable') {
                setError(m.humanVerificationUnavailable);
            } else if (code === 'registration_rate_limited') {
                setError(m.registrationRateLimited);
            } else if (code === 'registration_unavailable' || code === 'provisioning_failed') {
                setError(m.provisioningFailed);
            } else {
                setError(m.failedWithCode(code));
            }
            if (requiresHumanVerification) {
                setHumanToken('');
                setChallengeVersion((value) => value + 1);
            }
            setSubmitting(false);
        } catch (err) {
            setError(err instanceof Error ? err.message : m.networkError);
            if (requiresHumanVerification) {
                setHumanToken('');
                setChallengeVersion((value) => value + 1);
            }
            setSubmitting(false);
        }
    }

    async function handleResend() {
        if (!verificationEmail || resending) return;
        setResending(true);
        setError(null);
        setResendDone(false);
        try {
            const response = await fetch('/api/auth/resend-verification', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ email: verificationEmail }),
            });
            if (response.ok) setResendDone(true);
            else setError(m.failedWithCode(`resend_${response.status}`));
        } catch {
            setError(m.networkError);
        } finally {
            setResending(false);
        }
    }

    if (verificationEmail) {
        return (
            <div className="space-y-4" role="status">
                <p className="m-0 text-sm leading-6 text-muted-ink">{m.verificationSentTo(verificationEmail)}</p>
                <p className="m-0 text-xs text-minor-ink">{m.verificationExpiry}</p>
                <div className="flex flex-wrap items-center gap-3">
                    <Button type="button" variant="secondary" size="sm" onClick={handleResend} loading={resending}>
                        {resending ? m.resending : m.resend}
                    </Button>
                    {resendDone ? <span className="text-sm text-status-success-text">{m.resendDone}</span> : null}
                    {error ? <FormError>{error}</FormError> : null}
                </div>
                <p className="m-0 flex gap-4 text-sm">
                    <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={resending}
                        onClick={() => {
                            setVerificationEmail(null);
                            setResendDone(false);
                            setError(null);
                            setHumanToken('');
                            setChallengeVersion((value) => value + 1);
                            setSubmitting(false);
                        }}
                    >
                        {m.restart}
                    </Button>
                    <a href="/login" className="font-medium text-navy hover:text-brand-accent">
                        {m.goLogin}
                    </a>
                </p>
            </div>
        );
    }

    return (
        <>
            <form onSubmit={handleSubmit} className="space-y-3.5">
                <div>
                    <Label htmlFor="register-email" required>
                        {m.email}
                    </Label>
                    <Input
                        id="register-email"
                        type="email"
                        autoComplete="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="you@example.com"
                    />
                </div>
                <div>
                    <Label htmlFor="register-password" required>
                        {m.password}
                    </Label>
                    <Input
                        id="register-password"
                        type="password"
                        autoComplete="new-password"
                        required
                        minLength={8}
                        maxLength={128}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        error={!passwordLongEnough}
                    />
                    {!passwordLongEnough ? <FormError>{m.passwordTooShort}</FormError> : null}
                </div>
                <div>
                    <Label htmlFor="register-confirm" required>
                        {m.confirm}
                    </Label>
                    <Input
                        id="register-confirm"
                        type="password"
                        autoComplete="new-password"
                        required
                        value={confirm}
                        onChange={(e) => setConfirm(e.target.value)}
                        error={!passwordsMatch}
                    />
                    {!passwordsMatch ? <FormError>{m.passwordsMismatch}</FormError> : null}
                </div>
                <div>
                    <Label htmlFor="register-invite">{m.invite}</Label>
                    <Input
                        id="register-invite"
                        type="text"
                        autoComplete="off"
                        maxLength={64}
                        value={inviteCode}
                        onChange={(e) => {
                            setInviteCode(e.target.value);
                            // User-driven edit cancels the "已自动填入" badge —
                            // transparency: once they touch it, it's theirs.
                            if (prefilled) setPrefilled(false);
                            if (inviteError) setInviteError(null);
                        }}
                        placeholder={m.invitePlaceholder}
                        error={!!inviteError}
                    />
                    {inviteError ? <FormError>{inviteError}</FormError> : null}
                    {/* fix/invite-landing: prefill transparency hint. Only
                     *  shown when value was prefilled AND the user hasn't
                     *  edited it. */}
                    {prefilled && !inviteError ? (
                        <p className="m-0 mt-1 text-xs text-emerald-700" data-prefill-source="invite-link">
                            {m.invitePrefilled}
                        </p>
                    ) : (
                        <p className="m-0 mt-1 text-xs text-minor-ink">{m.inviteHint}</p>
                    )}
                </div>

                {requiresHumanVerification ? (
                    <div className="pt-1">
                        <Label htmlFor="register-human-verification" required>
                            {m.humanVerification}
                        </Label>
                        {turnstileSiteKey ? (
                            <TurnstileWidget
                                siteKey={turnstileSiteKey}
                                resetVersion={challengeVersion}
                                onToken={setHumanToken}
                                onError={() => setError(m.humanVerificationUnavailable)}
                            />
                        ) : (
                            <p className="m-0 text-sm text-status-error-text">{m.humanVerificationUnavailable}</p>
                        )}
                    </div>
                ) : null}

                <label className="flex items-start gap-2 text-sm text-muted-ink pt-1">
                    <input
                        type="checkbox"
                        checked={tosAccepted}
                        onChange={(e) => setTosAccepted(e.target.checked)}
                        required
                        className="mt-0.5 accent-navy"
                    />
                    <span>
                        {m.tosPrefix}{' '}
                        <a
                            href="/terms"
                            target="_blank"
                            rel="noopener"
                            className="text-navy font-medium hover:text-brand-accent"
                        >
                            {m.tosTerms}
                        </a>{' '}
                        {m.tosAnd}{' '}
                        <a
                            href="/privacy"
                            target="_blank"
                            rel="noopener"
                            className="text-navy font-medium hover:text-brand-accent"
                        >
                            {m.tosPrivacy}
                        </a>
                        {m.tosSuffix}
                    </span>
                </label>

                {error ? <FormError severity="banner">{error}</FormError> : null}

                <Button type="submit" block size="lg" loading={submitting} disabled={!formValid}>
                    {submitting ? m.submitting : m.submit}
                </Button>

                <p className="m-0 mt-2 text-center text-xs text-minor-ink">{m.verificationNote}</p>
            </form>

            <p className="m-0 mt-6 text-center text-sm text-minor-ink">
                {m.haveAccount}{' '}
                <a href="/login" className="text-muted-ink font-medium hover:text-brand-accent transition-colors">
                    {m.goLogin}
                </a>
            </p>
        </>
    );
}
