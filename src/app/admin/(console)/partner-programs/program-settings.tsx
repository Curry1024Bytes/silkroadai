'use client';

import { useSearchParams } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { resolveLocale } from '@/lib/locale';

interface ProgramState {
    whiteLabelEnabled: boolean;
    referralEnabled: boolean;
}

const COPY = {
    zh: {
        title: '代理模式',
        whiteLabelEnabled: {
            label: '白标代理',
            description: '关闭后暂停线上和线下的新开通，现有代理仍可运营，已提交订单可继续处理。',
        },
        referralEnabled: {
            label: '邀请赚佣金',
            description: '关闭后暂停新加入、创建邀请码和新增邀请归属，已归属客户的充值仍按原规则计算佣金。',
        },
        enabled: '已开启',
        disabled: '已关闭',
        save: '保存设置',
        saving: '保存中…',
        saved: '设置已保存。',
        failure: '保存失败，请重试。',
        expired: '仅超级管理员可以保存设置，请检查登录账号。',
    },
    en: {
        title: 'Partner Programs',
        whiteLabelEnabled: {
            label: 'White-label Partners',
            description:
                'Turning this off pauses new online and offline activations. Existing partners can continue operating and submitted orders can still be processed.',
        },
        referralEnabled: {
            label: 'Earn Referral Commission',
            description:
                'Turning this off pauses new memberships, new invite codes, and new referral attribution. Existing referrals continue to earn commission under the current rules.',
        },
        enabled: 'On',
        disabled: 'Off',
        save: 'Save settings',
        saving: 'Saving…',
        saved: 'Settings saved.',
        failure: 'Unable to save. Please try again.',
        expired: 'Only superadmins can save these settings. Check your signed-in account.',
    },
};

const PROGRAMS = ['whiteLabelEnabled', 'referralEnabled'] as const;

export function ProgramSettings({ initial }: { initial: ProgramState }) {
    const searchParams = useSearchParams();
    const t = COPY[resolveLocale(searchParams.get('lang'))];
    const dark = searchParams.get('theme') === 'dark';
    const [saved, setSaved] = useState(initial);
    const [draft, setDraft] = useState(initial);
    const [saving, setSaving] = useState(false);
    const [feedback, setFeedback] = useState<'saved' | 'failure' | 'expired' | null>(null);
    const changes: Partial<ProgramState> = {};
    for (const program of PROGRAMS) {
        if (draft[program] !== saved[program]) changes[program] = draft[program];
    }
    const changed = Object.keys(changes).length > 0;

    async function save(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!changed || saving) return;
        setSaving(true);
        setFeedback(null);
        try {
            const response = await fetch('/api/admin/partner-programs', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(changes),
            });
            if (response.status === 401 || response.status === 403) {
                setFeedback('expired');
                return;
            }
            if (!response.ok) throw new Error('Unable to save partner programs');
            const state: ProgramState = await response.json();
            setSaved(state);
            setDraft(state);
            setFeedback('saved');
        } catch {
            setFeedback('failure');
        } finally {
            setSaving(false);
        }
    }

    const text = dark ? 'text-slate-100' : 'text-slate-900';
    const muted = dark ? 'text-slate-300' : 'text-slate-600';
    return (
        <main className={`mx-auto w-full max-w-3xl space-y-5 px-4 py-6 sm:px-6 ${text}`}>
            <h1 className="text-2xl font-bold">{t.title}</h1>
            <form onSubmit={save} className="space-y-5">
                <div
                    className={[
                        'divide-y rounded-xl border',
                        dark
                            ? 'divide-slate-700 border-slate-700 bg-slate-800'
                            : 'divide-slate-200 border-slate-200 bg-white',
                    ].join(' ')}
                >
                    {PROGRAMS.map((program) => (
                        <label
                            key={program}
                            className="flex cursor-pointer items-center justify-between gap-4 px-4 py-4 has-disabled:cursor-not-allowed has-disabled:opacity-60 sm:px-5"
                        >
                            <span className="min-w-0 space-y-1">
                                <span id={`${program}-label`} className="block text-sm font-semibold">
                                    {t[program].label}
                                </span>
                                <span
                                    id={`${program}-description`}
                                    className={`block text-sm leading-relaxed ${muted}`}
                                >
                                    {t[program].description}
                                </span>
                            </span>
                            <span className="flex min-h-11 shrink-0 items-center gap-2">
                                <input
                                    type="checkbox"
                                    role="switch"
                                    id={program}
                                    aria-labelledby={`${program}-label`}
                                    aria-describedby={`${program}-description`}
                                    checked={draft[program]}
                                    disabled={saving}
                                    className="peer sr-only"
                                    onChange={(event) => {
                                        const checked = event.currentTarget.checked;
                                        setDraft((previous) => ({ ...previous, [program]: checked }));
                                        setFeedback(null);
                                    }}
                                />
                                <span
                                    aria-hidden="true"
                                    className={[
                                        "relative h-6 w-11 rounded-full bg-slate-500 after:absolute after:top-0.5 after:left-0.5 after:h-5 after:w-5 after:rounded-full after:bg-white after:content-['']",
                                        'peer-checked:bg-indigo-600 peer-checked:after:translate-x-5 peer-focus-visible:ring-2 peer-focus-visible:ring-indigo-500 peer-focus-visible:ring-offset-2',
                                        'motion-safe:transition-colors motion-safe:after:transition-transform',
                                        dark
                                            ? 'peer-focus-visible:ring-offset-slate-800'
                                            : 'peer-focus-visible:ring-offset-white',
                                    ].join(' ')}
                                />
                                <span aria-hidden="true" className={`text-xs font-medium ${muted}`}>
                                    {draft[program] ? t.enabled : t.disabled}
                                </span>
                            </span>
                        </label>
                    ))}
                </div>
                <div className="flex flex-wrap items-center gap-3">
                    <button
                        type="submit"
                        disabled={!changed || saving}
                        className="min-h-11 cursor-pointer rounded-lg bg-indigo-600 px-4 text-sm font-semibold text-white hover:bg-indigo-700 focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                        {saving ? t.saving : t.save}
                    </button>
                    {feedback && (
                        <p
                            role={feedback === 'saved' ? 'status' : 'alert'}
                            className={
                                feedback === 'saved'
                                    ? `text-sm ${muted}`
                                    : dark
                                      ? 'text-sm text-red-300'
                                      : 'text-sm text-red-700'
                            }
                        >
                            {t[feedback]}
                        </p>
                    )}
                </div>
            </form>
        </main>
    );
}
