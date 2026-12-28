'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { FormError } from '@/components/ui/FormError';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { TurnstileWidget } from '@/components/auth/TurnstileWidget';

/**
 * Admin login form. Reuses the customer `POST /api/auth/login` (same
 * silkroad_session cookie) — admin and customer share one login per design
 * §3.2. On success we hard-nav to /admin; the role check happens server-side
 * (the /admin layout + the login page itself bounce non-admins back here with
 * a notice). No OAuth / register affordances — admins are provisioned via
 * scripts/grant-admin.ts, not self-signup.
 */
export function AdminLoginForm({
    requiresHumanVerification = false,
    turnstileSiteKey = '',
}: {
    requiresHumanVerification?: boolean;
    turnstileSiteKey?: string;
}) {
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [humanToken, setHumanToken] = useState('');
    const [challengeVersion, setChallengeVersion] = useState(0);

    function resetChallenge() {
        if (!requiresHumanVerification) return;
        setHumanToken('');
        setChallengeVersion((version) => version + 1);
    }

    async function handleSubmit(e: React.FormEvent) {
        e.preventDefault();
        if (submitting) return;
        if (requiresHumanVerification && !humanToken) {
            setError('请先完成人机验证。');
            return;
        }
        setSubmitting(true);
        setError(null);
        try {
            const r = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({
                    email,
                    password,
                    ...(requiresHumanVerification ? { human_token: humanToken } : {}),
                }),
            });
            if (r.ok) {
                window.location.href = '/admin';
                return;
            }
            const data = await r.json().catch(() => ({}));
            resetChallenge();
            setError(
                typeof data?.error === 'string'
                    ? data.error === 'human_verification_failed'
                        ? '人机验证未通过，请重新验证。'
                        : data.error === 'human_verification_unavailable'
                          ? '人机验证暂不可用，请稍后重试。'
                          : data.error === 'invalid_credentials'
                            ? '邮箱或密码错误'
                            : data.error === 'invalid_input'
                              ? '请检查邮箱格式或密码长度'
                              : `登录失败:${data.error}`
                    : `登录失败 (${r.status})`,
            );
            setSubmitting(false);
        } catch (err) {
            resetChallenge();
            setError(err instanceof Error ? err.message : '网络错误,请稍后重试');
            setSubmitting(false);
        }
    }

    return (
        <form onSubmit={handleSubmit} className="space-y-3.5">
            <div>
                <Label htmlFor="admin-email">邮箱</Label>
                <Input
                    id="admin-email"
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    error={!!error}
                />
            </div>
            <div>
                <Label htmlFor="admin-password">密码</Label>
                <Input
                    id="admin-password"
                    type="password"
                    autoComplete="current-password"
                    required
                    minLength={1}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    error={!!error}
                />
            </div>
            {requiresHumanVerification ? (
                <div className="pt-1">
                    <Label htmlFor="login-human-verification" required>
                        人机验证
                    </Label>
                    {turnstileSiteKey ? (
                        <TurnstileWidget
                            action="login"
                            siteKey={turnstileSiteKey}
                            resetVersion={challengeVersion}
                            onToken={(token) => {
                                setHumanToken(token);
                                if (token) setError(null);
                            }}
                            onError={() => {
                                setHumanToken('');
                                setError('人机验证暂不可用，请稍后重试。');
                            }}
                        />
                    ) : (
                        <p className="m-0 mt-1 text-sm text-red-600">人机验证暂不可用，请稍后重试。</p>
                    )}
                </div>
            ) : null}
            <FormError>{error}</FormError>
            <Button
                type="submit"
                block
                loading={submitting}
                disabled={
                    submitting ||
                    !email ||
                    !password ||
                    (requiresHumanVerification && (!turnstileSiteKey || !humanToken))
                }
            >
                {submitting ? '登录中…' : '登录'}
            </Button>
        </form>
    );
}
