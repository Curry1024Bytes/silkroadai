'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { FormError } from '@/components/ui/FormError';

export function CancelApplication({ orderId, locale }: { orderId: string; locale: 'zh' | 'en' }) {
    const router = useRouter();
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const en = locale === 'en';
    async function cancel() {
        if (!window.confirm(en ? 'Cancel this partner application?' : '确认取消本次代理开通申请？')) return;
        setSubmitting(true);
        setError(null);
        try {
            const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}/cancel`, { method: 'POST' });
            if (!response.ok) throw new Error((await response.json()).error);
            router.refresh();
        } catch (error) {
            setError(
                error instanceof Error && error.message
                    ? error.message
                    : en
                      ? 'Could not cancel the application.'
                      : '取消申请失败。',
            );
        } finally {
            setSubmitting(false);
        }
    }
    return (
        <div>
            <Button type="button" variant="ghost" loading={submitting} onClick={cancel}>
                {en ? 'Cancel application' : '取消申请'}
            </Button>
            <FormError>{error}</FormError>
        </div>
    );
}
