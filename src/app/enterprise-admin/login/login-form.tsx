'use client';

import { useState } from 'react';
import { useLoginChallenge, type LoginChallengeProps } from '@/components/auth/useLoginChallenge';

export function AdminLoginForm(verification: LoginChallengeProps) {
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const challenge = useLoginChallenge(verification);

    async function onSubmit(e: React.FormEvent) {
        e.preventDefault();
        if (busy || !challenge.ready) return;
        setBusy(true);
        setError(null);
        try {
            const res = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    email,
                    password,
                    ...challenge.fields,
                }),
            });
            if (res.ok) {
                window.location.href = '/enterprise-admin';
                return;
            }
            const data = await res.json().catch(() => ({}));
            challenge.reset();
            setError(
                challenge.errorMessage(data?.error) ?? (res.status === 401 ? '邮箱或密码错误' : '登录失败,请稍后重试'),
            );
        } catch {
            challenge.reset();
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
            {challenge.widget}
            {error && <p className="text-sm text-red-600">{error}</p>}
            <button
                type="submit"
                disabled={busy || !challenge.ready}
                className="w-full rounded-md bg-gray-900 px-4 py-2 text-sm font-medium text-white hover:bg-gray-700 disabled:opacity-50"
            >
                {busy ? '登录中…' : '登录'}
            </button>
        </form>
    );
}
