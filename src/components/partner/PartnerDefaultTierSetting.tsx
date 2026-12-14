'use client';

import { useEffect, useState } from 'react';
import { BillingGroupSelect } from '@/components/admin/BillingGroupSelect';

type Settings = {
    default_tier_key: string | null;
    automatic_tier_key: string | null;
    default_tier_available: boolean;
    tiers: { key: string; display_name: string; description: string | null; newapi_group: string }[];
};

const endpoint = '/api/partner/default-tier';

export function PartnerDefaultTierSetting({ locale = 'zh' }: { locale?: string }) {
    const en = locale === 'en';
    const [settings, setSettings] = useState<Settings | null>(null);
    const [selection, setSelection] = useState('');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const [saved, setSaved] = useState(false);

    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        fetch(endpoint, { signal, cache: 'no-store' })
            .then(async (response) => {
                if (!response.ok) throw new Error('tiers_unavailable');
                const data: Settings = await response.json();
                if (signal.aborted) return;
                setSettings(data);
                setSelection(data.default_tier_key ?? '');
            })
            .catch(() => {
                if (!signal.aborted)
                    setError(en ? 'Unable to load tiers. Please refresh.' : '分组加载失败，请刷新重试。');
            });
        return () => controller.abort();
    }, [en]);

    async function save() {
        setSaving(true);
        setError('');
        setSaved(false);
        try {
            const response = await fetch(endpoint, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ tier_key: selection || null }),
            });
            const data = await response.json();
            if (!response.ok) {
                if (data.error === 'tier_not_sellable') {
                    setError(
                        en
                            ? 'This tier is no longer available. Refresh and choose another.'
                            : '该分组已不可售，请刷新后重新选择。',
                    );
                    return;
                }
                throw new Error('save_failed');
            }
            setSettings(data);
            setSelection(data.default_tier_key ?? '');
            setSaved(true);
        } catch {
            setError(en ? 'Unable to save the default tier. Please retry.' : '默认分组保存失败，请重试。');
        } finally {
            setSaving(false);
        }
    }

    const automatic = settings?.tiers.find((tier) => tier.key === settings.automatic_tier_key);
    const staleKey = settings && !settings.default_tier_available ? settings.default_tier_key : null;
    const automaticLabel = en ? 'Automatic' : '自动选择';
    const emptyLabel = error ? (en ? 'Unavailable' : '暂不可用') : en ? 'Loading…' : '加载中…';
    const title = en ? 'Default tier for customer keys' : '客户 Key 默认分组';
    return (
        <section className="rounded-2xl border border-portal-line bg-portal-panel p-5 shadow-sm sm:p-6">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                <div className="max-w-xl">
                    <h2 className="m-0 text-base font-semibold text-portal-ink">{title}</h2>
                    <p className="mb-0 mt-1 text-sm leading-6 text-portal-muted">
                        {en
                            ? 'New customers receive their first key in this tier. A fixed tier is also preselected for new keys. Existing keys, your own keys and other sites are unaffected.'
                            : '新客户注册时，系统按此分组发放首把 Key。指定分组后，新建 Key 时也会预选它。不影响已有 Key、代理自用 Key 或其他站点。'}
                    </p>
                </div>
                <div className="flex w-full flex-col items-stretch gap-2 sm:flex-row sm:items-center lg:max-w-md">
                    <BillingGroupSelect
                        ariaLabel={title}
                        className="w-full rounded-lg border border-portal-line bg-portal-panel px-3 py-2 text-sm text-portal-ink transition focus-visible:ring-2 focus-visible:ring-portal-gold/40"
                        value={selection}
                        disabled={saving || !settings || (!settings.tiers.length && !staleKey)}
                        onValueChange={(value) => {
                            setSelection(value);
                            setSaved(false);
                            setError('');
                        }}
                        options={[
                            {
                                value: '',
                                name: !settings
                                    ? emptyLabel
                                    : automatic
                                      ? `${automaticLabel} · ${automatic.newapi_group}`
                                      : automaticLabel,
                                description: !settings
                                    ? null
                                    : en
                                      ? 'Platform default if available, otherwise the first sellable tier.'
                                      : '平台默认分组不可售时，使用首个可售分组。',
                            },
                            ...(staleKey
                                ? [
                                      {
                                          value: staleKey,
                                          name: en ? 'Unavailable tier' : '原分组已不可售',
                                          disabled: true,
                                      },
                                  ]
                                : []),
                            ...(settings?.tiers ?? []).map((tier) => ({
                                value: tier.key,
                                name: tier.newapi_group,
                                description:
                                    tier.display_name === tier.newapi_group ? tier.description : tier.display_name,
                            })),
                        ]}
                    />
                    <button
                        type="button"
                        disabled={saving || !settings || selection === (settings.default_tier_key ?? '')}
                        onClick={save}
                        className="min-h-10 shrink-0 rounded-lg bg-portal-ink px-4 py-2 text-sm font-medium text-white transition hover:bg-portal-ink/90 disabled:cursor-not-allowed disabled:opacity-45"
                    >
                        {saving ? (en ? 'Saving…' : '保存中…') : en ? 'Save default' : '保存默认分组'}
                    </button>
                </div>
            </div>
            {error && (
                <p role="alert" className="mb-0 mt-3 text-sm text-status-error-text">
                    {error}
                </p>
            )}
            {saved && (
                <p role="status" className="mb-0 mt-3 text-sm text-status-success-text">
                    {en ? 'Default tier saved.' : '默认分组已保存。'}
                </p>
            )}
            {settings && (!settings.tiers.length || staleKey) && (
                <p
                    role="status"
                    className="mb-0 mt-3 rounded-lg bg-status-warning-bg px-3 py-2 text-sm text-status-warning-text"
                >
                    {!settings.tiers.length
                        ? en
                            ? 'No sellable tiers. Publish retail prices before accepting new customers.'
                            : '暂无可售分组，请先发布客户售价，再开放注册。'
                        : en
                          ? 'Your saved tier is unavailable. Choose another tier or Automatic and save to resume signups.'
                          : '原默认分组已不可售，本站新客户暂时无法注册。请改选其他分组或「自动选择」并保存。'}
                </p>
            )}
        </section>
    );
}
