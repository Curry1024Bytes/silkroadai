'use client';

import { useEffect, useId, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { FormError } from '@/components/ui/FormError';
import { Input } from '@/components/ui/Input';
import { useLocale, useMessages } from '@/lib/i18n/client';
import { partnerMessages } from '@/lib/i18n/messages/partner';

interface BrandData {
    brand_name: string;
    logo_url: string | null;
    primary_color: string | null;
    support_email: string | null;
    support_wechat: string | null;
}

type BrandField = keyof BrandData;
const BRAND_FIELDS: BrandField[] = ['brand_name', 'logo_url', 'primary_color', 'support_email', 'support_wechat'];
const BRAND_API = '/api/partner/brand';

export function PartnerBrandForm({ embedded = false }: { embedded?: boolean }) {
    const router = useRouter();
    const m = useMessages(partnerMessages);
    const locale = useLocale();
    const fieldId = useId();
    const [brand, setBrand] = useState<BrandData | null>(null);
    const [form, setForm] = useState<BrandData | null>(null);
    const [loadFailed, setLoadFailed] = useState(false);
    const [loadAttempt, setLoadAttempt] = useState(0);
    const [error, setError] = useState('');
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);

    useEffect(() => {
        const controller = new AbortController();
        async function loadBrand() {
            try {
                const response = await fetch(BRAND_API, { cache: 'no-store', signal: controller.signal });
                if (!response.ok) throw new Error('Brand request failed');
                const { brand: current } = await response.json();
                if (typeof current?.brand_name !== 'string') throw new Error('Brand response is incomplete');
                if (controller.signal.aborted) return;
                setBrand(current);
                setForm(current);
            } catch {
                if (!controller.signal.aborted) setLoadFailed(true);
            }
        }
        void loadBrand();
        return () => controller.abort();
    }, [loadAttempt]);

    function updateField(field: BrandField, value: string) {
        setForm((current) => (current ? { ...current, [field]: value } : current));
        setSaved(false);
        setError('');
    }

    async function handleSave(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!brand || !form || saving) return;
        if (!form.brand_name.trim()) {
            setError(m.brand.emptyBrandName);
            return;
        }
        const next: BrandData = {
            brand_name: form.brand_name,
            logo_url: form.logo_url || null,
            primary_color: form.primary_color || null,
            support_email: form.support_email || null,
            support_wechat: form.support_wechat || null,
        };
        const body = Object.fromEntries(
            BRAND_FIELDS.filter((field) => next[field] !== brand[field]).map((field) => [field, next[field]]),
        );
        setError('');
        if (Object.keys(body).length === 0) {
            setSaved(true);
            return;
        }

        setSaving(true);
        setSaved(false);
        try {
            const response = await fetch(BRAND_API, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const data = await response.json();
            if (!response.ok) {
                setError(data.message || data.error || m.common.saveFailed);
                return;
            }
            if (typeof data.brand?.brand_name !== 'string') throw new Error('Brand response is incomplete');
            setBrand(data.brand);
            setForm(data.brand);
            setSaved(true);
            if (embedded) router.refresh();
        } catch {
            setError(m.common.saveFailed);
        } finally {
            setSaving(false);
        }
    }

    const inputId = (field: BrandField) => `${fieldId}-${field}`;
    const label = 'mb-1.5 block text-sm font-medium text-portal-ink';
    const input = 'min-w-0 border-portal-line bg-portal-canvas';

    return (
        <div className={embedded ? 'min-w-0 space-y-4' : 'mx-auto max-w-xl space-y-5 p-4 sm:p-6'}>
            {embedded ? null : (
                <header>
                    <h1 className="text-2xl font-bold text-portal-ink">{m.brand.title}</h1>
                    <p className="mt-1 text-sm text-portal-muted">{m.brand.intro}</p>
                </header>
            )}
            {loadFailed ? (
                <div className="space-y-3">
                    <FormError severity="banner">{m.common.loadFailed}</FormError>
                    <Button
                        variant="secondary"
                        onClick={() => {
                            setLoadFailed(false);
                            setLoadAttempt((attempt) => attempt + 1);
                        }}
                    >
                        {locale === 'en' ? 'Try again' : '重试'}
                    </Button>
                </div>
            ) : !form ? (
                <p role="status" className="text-sm text-portal-muted">
                    {m.common.loading}
                </p>
            ) : (
                <form className="space-y-4" onSubmit={handleSave} aria-busy={saving}>
                    <FormError severity="banner">{error}</FormError>
                    <fieldset disabled={saving} className="min-w-0 space-y-4">
                        <div>
                            <label htmlFor={inputId('brand_name')} className={label}>
                                {m.brand.brandName}
                            </label>
                            <Input
                                id={inputId('brand_name')}
                                name="brand_name"
                                autoComplete="organization"
                                value={form.brand_name}
                                onChange={(event) => updateField('brand_name', event.target.value)}
                                maxLength={100}
                                required
                                className={input}
                            />
                        </div>
                        <div>
                            <label htmlFor={inputId('logo_url')} className={label}>
                                {m.brand.logoUrl}
                            </label>
                            <Input
                                id={inputId('logo_url')}
                                name="logo_url"
                                inputMode="url"
                                value={form.logo_url ?? ''}
                                onChange={(event) => updateField('logo_url', event.target.value)}
                                maxLength={500}
                                className={input}
                                placeholder="https://..."
                            />
                            {form.logo_url?.startsWith('https://') ? (
                                // eslint-disable-next-line @next/next/no-img-element -- External partner logos may use any HTTPS origin.
                                <img
                                    src={form.logo_url}
                                    alt={m.brand.preview}
                                    className="mt-2 h-10 max-w-full object-contain object-left"
                                />
                            ) : null}
                        </div>
                        <div>
                            <label htmlFor={inputId('primary_color')} className={label}>
                                {m.brand.primaryColor}
                            </label>
                            <Input
                                id={inputId('primary_color')}
                                name="primary_color"
                                value={form.primary_color ?? ''}
                                onChange={(event) => updateField('primary_color', event.target.value)}
                                maxLength={7}
                                className={`${input} font-mono`}
                                placeholder="#1E3A8A"
                            />
                            {form.primary_color && /^#[0-9a-f]{6}$/i.test(form.primary_color) ? (
                                <div className="mt-2 flex items-center gap-2 text-sm text-portal-muted">
                                    <span
                                        className="inline-block size-5 rounded border border-portal-line"
                                        style={{ backgroundColor: form.primary_color }}
                                        aria-hidden="true"
                                    />
                                    {m.brand.preview}
                                </div>
                            ) : null}
                        </div>
                        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                            <div className="min-w-0">
                                <label htmlFor={inputId('support_email')} className={label}>
                                    {m.brand.supportEmail}
                                </label>
                                <Input
                                    id={inputId('support_email')}
                                    name="support_email"
                                    type="email"
                                    value={form.support_email ?? ''}
                                    onChange={(event) => updateField('support_email', event.target.value)}
                                    maxLength={254}
                                    className={input}
                                />
                            </div>
                            <div className="min-w-0">
                                <label htmlFor={inputId('support_wechat')} className={label}>
                                    {m.brand.supportWechat}
                                </label>
                                <Input
                                    id={inputId('support_wechat')}
                                    name="support_wechat"
                                    value={form.support_wechat ?? ''}
                                    onChange={(event) => updateField('support_wechat', event.target.value)}
                                    maxLength={64}
                                    className={input}
                                />
                            </div>
                        </div>
                    </fieldset>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-end">
                        {saved ? (
                            <p role="status" className="text-sm font-medium text-status-success-text">
                                {m.brand.saved}
                            </p>
                        ) : null}
                        <Button type="submit" loading={saving}>
                            {saving ? m.common.saving : m.brand.saveButton}
                        </Button>
                    </div>
                </form>
            )}
        </div>
    );
}
