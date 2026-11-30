'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { Button } from '@/components/ui/Button';
import type { Locale } from '@/lib/i18n';

export function RegistrationControl({
    signupEnabled,
    canOpen,
    locale,
}: {
    signupEnabled: boolean;
    canOpen: boolean;
    locale: Locale;
}) {
    const router = useRouter();
    const [saving, setSaving] = useState(false);
    const [refreshing, startTransition] = useTransition();
    const [error, setError] = useState('');
    const en = locale === 'en';
    const pending = saving || refreshing;
    const failureMessage = en ? 'Could not update registration. Try again.' : '注册设置保存失败，请重试。';

    async function updateRegistration() {
        setSaving(true);
        setError('');
        try {
            const response = await fetch('/api/portal/partner/onboarding-status', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ signupEnabled: !signupEnabled }),
            });
            if (!response.ok) {
                const data = await response.json().catch(() => null);
                setError(!en && typeof data?.message === 'string' ? data.message : failureMessage);
                return;
            }
            startTransition(() => router.refresh());
        } catch {
            setError(failureMessage);
        } finally {
            setSaving(false);
        }
    }

    return (
        <div className="space-y-2 sm:text-right">
            <Button
                variant={signupEnabled ? 'secondary' : 'primary'}
                loading={pending}
                disabled={!signupEnabled && !canOpen}
                onClick={updateRegistration}
            >
                {signupEnabled ? (en ? 'Pause registration' : '暂停注册') : en ? 'Open registration' : '开放注册'}
            </Button>
            {error && (
                <p role="alert" className="text-sm text-status-error-text">
                    {error}
                </p>
            )}
        </div>
    );
}
