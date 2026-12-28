'use client';

import { useState } from 'react';
import { TurnstileWidget } from '@/components/auth/TurnstileWidget';

export function AdminLoginForm({
    requiresHumanVerification = false,
    turnstileSiteKey = '',
}: {
    requiresHumanVerification?: boolean;
    turnstileSiteKey?: string;
}) {
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [humanToken, setHumanToken] = useState('');
    const [challengeVersion, setChallengeVersion] = useState(0);

    function resetChallenge() {
        if (!requiresHumanVerification) return;
        setHumanToken('');
        setChallengeVersion((version) => version + 1);
    }

    async function onSubmit(e: React.FormEvent) {
        e.preventDefault();
        if (busy) return;
        if (requiresHumanVerification && !humanToken) {
            setError('请先完成人机验证。');
            return;
        }
        setBusy(true);
        setError(null);
        try {
            const res = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    email,
                    password,
                    ...(requiresHumanVerification ? { human_token: humanToken } : {}),
                }),
            });
            if (res.ok) {
                window.location.href = '/enterprise-admin';
                return;
            }
            const data = await res.json().catch(() => ({}));
            resetChallenge();
            setError(
                data?.error === 'human_verification_failed'
                    ? '人机验证未通过，请重新验证。'
                    : data?.error === 'human_verification_unavailable'
                      ? '人机验证暂不可用，请稍后重试。'
                      : res.status === 401
                        ? '邮箱或密码错误'
                        : '登录失败,请稍后重试',
            );
        } catch {
            resetChallenge();
            setError('网络错误,请稍后重试');
        } finally {
            setBusy(false);
        }
    }

    return (
        <form onSubmit={onSubmit} className="space-y-4">
            <input
                type="email"
                required
                placeholder="管理员邮箱"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
            />
            <input
                type="password"
                required
                placeholder="密码"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
            />
            {requiresHumanVerification ? (
                <div>
                    <label htmlFor="login-human-verification" className="block text-sm font-medium text-gray-700">
                        人机验证
                    </label>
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
                        <p className="text-sm text-red-600">人机验证暂不可用，请稍后重试。</p>
                    )}
                </div>
            ) : null}
            {error && <p className="text-sm text-red-600">{error}</p>}
            <button
                type="submit"
                disabled={busy || (requiresHumanVerification && (!turnstileSiteKey || !humanToken))}
                className="w-full rounded-md bg-gray-900 px-4 py-2 text-sm font-medium text-white hover:bg-gray-700 disabled:opacity-50"
            >
                {busy ? '登录中…' : '登录'}
            </button>
        </form>
    );
}
