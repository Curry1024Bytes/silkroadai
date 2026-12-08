'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { Button } from '@/components/ui/Button';
import type { Locale } from '@/lib/i18n';

export function StudioControl({ enabled, locale }: { enabled: boolean; locale: Locale }) {
    const router = useRouter();
    const [saving, setSaving] = useState(false);
    const [refreshing, startTransition] = useTransition();
    const [error, setError] = useState(false);
    const en = locale === 'en';

    async function updateAccess() {
        setSaving(true);
        setError(false);
        try {
            const response = await fetch('/api/portal/partner/studio', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: !enabled }),
            });
            if (!response.ok) throw new Error('update failed');
            startTransition(() => router.refresh());
        } catch {
            setError(true);
        } finally {
            setSaving(false);
        }
    }

    return (
        <section className="rounded-xl border border-portal-line bg-portal-panel p-4 sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0 flex-1 basis-64">
                    <h2 className="font-semibold text-portal-ink">{en ? 'Comic Studio' : '漫剧创作'}</h2>
                    <p className="mt-1 text-sm text-portal-muted">
                        {enabled
                            ? en
                                ? 'Customers with a provisioned workspace can access the studio.'
                                : '已配置工作台的客户可使用漫剧创作。'
                            : en
                              ? 'Customer access is paused.'
                              : '客户创作权限已暂停。'}
                    </p>
                </div>
                <Button
                    variant={enabled ? 'secondary' : 'primary'}
                    loading={saving || refreshing}
                    onClick={updateAccess}
                >
                    {enabled ? (en ? 'Pause access' : '暂停客户权限') : en ? 'Enable access' : '开放客户权限'}
                </Button>
            </div>
            {error && (
                <p role="alert" className="mt-2 text-sm text-status-error-text">
                    {en ? 'Could not update access. Try again.' : '创作权限保存失败，请重试。'}
                </p>
            )}
        </section>
    );
}
