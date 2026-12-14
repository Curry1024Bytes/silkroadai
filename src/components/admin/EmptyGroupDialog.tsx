'use client';
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ShieldCheck, X } from 'lucide-react';
import type { Choice, Impact } from '@/lib/admin/empty-group-plan';

export function EmptyGroupDialog({
    groupId,
    en,
    isDark,
    onClose,
    onJob,
}: {
    groupId: string;
    en: boolean;
    isDark: boolean;
    onClose: () => void;
    onJob: (id: string) => void;
}) {
    const ref = useRef<HTMLDialogElement>(null);
    const [choice, setChoice] = useState<Choice>({ mode: 'revoke', targetId: null, accountId: null });
    const [impact, setImpact] = useState<Impact | null>(null);
    const [checked, setChecked] = useState<Choice | null>(null),
        [saving, setSaving] = useState(false),
        [name, setName] = useState(''),
        [confirmed, setConfirmed] = useState(false),
        [error, setError] = useState('');
    const ready = checked === choice;
    const [retry, setRetry] = useState(0);
    const t = (zh: string, english: string) => (en ? english : zh);
    const url = `/api/admin/channel-groups/${encodeURIComponent(groupId)}/retire-empty`;
    useEffect(() => {
        const el = ref.current;
        el?.showModal();
        return () => el?.close();
    }, []);
    function update(next: Choice) {
        setChecked(null);
        setConfirmed(false);
        setName('');
        setChoice(next);
    }
    useEffect(() => {
        const controller = new AbortController();
        setError('');
        void fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'preview', choice }),
            signal: controller.signal,
        })
            .then(async (res) => {
                const body = await res.json();
                if (controller.signal.aborted) return;
                if (!res.ok || !body.preview) throw new Error(body.message || '无法核实分组，请重试。');
                setImpact(body.preview);
                setChecked(choice);
            })
            .catch((e) => {
                if (!controller.signal.aborted) setError(e.message);
            });
        return () => controller.abort();
    }, [choice, url, retry]);
    const canApply =
        ready &&
        !!impact?.previewToken &&
        !impact.issues.length &&
        name === impact.name &&
        (!impact.accounts || confirmed) &&
        !saving;
    async function submit() {
        if (!canApply || !impact) return;
        setSaving(true);
        setError('');
        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'apply',
                    choice,
                    previewToken: impact.previewToken,
                    confirmName: name,
                    confirmAccounts: confirmed,
                }),
            });
            const data = await res.json();
            if (!res.ok || !data.jobId)
                throw new Error(data.message || t('请在删除任务中核对结果。', 'Check saved tasks for the result.'));
            onJob(data.jobId);
        } catch (e) {
            setError(e instanceof Error ? e.message : '请检查已保存任务。');
            setChecked(null);
            setSaving(false);
        }
    }
    const field = `block mt-1.5 min-h-11 w-full min-w-0 rounded-lg border px-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600 ${isDark ? 'bg-slate-900 border-slate-600' : 'bg-white border-slate-300'}`;
    const select = (type: 'targetId' | 'accountId', label: string) => (
        <label className="block min-w-0 text-sm font-semibold">
            {label}
            <select
                className={field}
                value={choice[type] ?? ''}
                disabled={saving}
                onChange={(e) => update({ ...choice, [type]: e.target.value || null })}
            >
                <option value="">{t('请选择接收分组', 'Select a destination')}</option>
                {impact?.targets.map((row) => (
                    <option key={row.id} value={row.id}>
                        {row.name} · ×{row.ratio} · {row.models} {t('个模型', 'models')}
                    </option>
                ))}
            </select>
        </label>
    );
    const muted = isDark ? 'text-slate-300' : 'text-slate-600';
    return (
        <dialog
            ref={ref}
            onCancel={(e) => {
                e.preventDefault();
                if (!saving) onClose();
            }}
            aria-labelledby="empty-title"
            className={`m-auto max-h-[92dvh] w-[calc(100%-1.5rem)] max-w-xl flex-col overflow-hidden open:flex rounded-2xl p-0 text-sm shadow-2xl backdrop:bg-slate-950/55 ${isDark ? 'bg-slate-900 text-white' : 'bg-white text-slate-900'}`}
        >
            <header className="flex shrink-0 items-start gap-3 px-5 pt-5">
                <span className="rounded-xl bg-rose-100 p-2 text-rose-700">
                    <AlertTriangle size={20} />
                </span>
                <div className="min-w-0 flex-1">
                    <h2 id="empty-title" className="text-lg font-semibold">
                        {t('删除分组', 'Delete group')}
                    </h2>
                    <p className={`break-words ${muted}`}>
                        {impact?.name} {impact?.ratio != null && ` · ×${impact.ratio}`}
                    </p>
                </div>
                <button
                    type="button"
                    aria-label={t('关闭', 'Close')}
                    disabled={saving}
                    onClick={onClose}
                    className="rounded-lg p-2 hover:bg-slate-400/15"
                >
                    <X size={18} />
                </button>
            </header>
            <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain px-5 py-4">
                {impact && (
                    <>
                        <dl
                            className={`grid grid-cols-2 gap-3 rounded-xl p-4 sm:grid-cols-3 ${isDark ? 'bg-slate-800' : 'bg-slate-50'}`}
                        >
                            {[
                                [t('关联模型', 'Models'), impact.models],
                                [t('关联渠道', 'Channels'), impact.channels],
                                [t('关联客户', 'Customers'), impact.customers],
                                [t('客户 Key', 'Customer keys'), impact.customerKeys],
                                [t('系统 Key', 'System keys'), impact.systemKeys],
                                [t('归属账号', 'Accounts'), impact.accounts],
                            ].map(([label, n]) => (
                                <div key={label}>
                                    <dt className={`text-xs ${muted}`}>{label}</dt>
                                    <dd className="mt-1 text-xl font-semibold tabular-nums">{n}</dd>
                                </div>
                            ))}
                        </dl>
                        <fieldset disabled={saving} className="space-y-2">
                            <legend className="font-semibold">{t('客户 Key 处理方式', 'Customer keys')}</legend>
                            {(['revoke', 'migrate'] as const).map((mode) => (
                                <label
                                    key={mode}
                                    className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border px-3 ${choice.mode === mode ? 'border-teal-500 bg-teal-500/5' : 'border-slate-400/35'}`}
                                >
                                    <input
                                        type="radio"
                                        name="mode"
                                        checked={choice.mode === mode}
                                        onChange={() => update({ ...choice, mode, targetId: null })}
                                        className="accent-teal-600"
                                    />
                                    {mode === 'revoke'
                                        ? t('直接删除，作废所属客户 Key', 'Revoke customer keys')
                                        : t('迁移到其他分组，保留原 Key', 'Move customer keys without rotation')}
                                </label>
                            ))}
                        </fieldset>
                        {choice.mode === 'migrate' && (
                            <>
                                {select('targetId', t('Key 接收分组', 'Key destination'))}
                                <p className={`text-xs ${muted}`}>
                                    {t(
                                        '迁移后按目标分组的模型范围和价格计费。',
                                        'Destination models and prices will apply.',
                                    )}
                                </p>
                            </>
                        )}
                        {impact.accounts > 0 && (
                            <>
                                {select('accountId', t('账号接收分组', 'Account destination'))}
                                <label className="flex gap-2 rounded-xl bg-amber-100 p-3 text-xs leading-5 text-amber-950">
                                    <input
                                        className="mt-1 self-start"
                                        type="checkbox"
                                        disabled={saving || !choice.accountId}
                                        checked={confirmed}
                                        onChange={(e) => setConfirmed(e.target.checked)}
                                    />
                                    {t(
                                        `确认变更 ${impact.accounts} 个账号的归属（含 ${impact.admins} 个管理员）。这些账号需要重新登录，分组权益可能变化。`,
                                        `Reassign ${impact.accounts} accounts including ${impact.admins} administrators. Sessions end and group privileges may change.`,
                                    )}
                                </label>
                            </>
                        )}
                        <p className={`flex gap-2 text-xs leading-5 ${muted}`}>
                            <ShieldCheck size={17} className="shrink-0 text-teal-600" />
                            {t(
                                `系统 Key 将撤销。保留余额、账单、价格历史和 ${impact.archived} 条已失效 Key 记录。删除后无法撤销。`,
                                `System keys will be revoked. Balances, bills, price history and ${impact.archived} inactive records are preserved. This cannot be undone.`,
                            )}
                        </p>
                        {ready && impact.issues.length > 0 && (
                            <ul className="rounded-xl bg-amber-50 p-3 text-xs leading-5 text-amber-950">
                                {impact.issues.map((x) => (
                                    <li key={x}>{x}</li>
                                ))}
                            </ul>
                        )}
                        {ready && impact.previewToken && (
                            <label className="block break-words">
                                {t('输入分组名确认删除', 'Type the group name to confirm')}{' '}
                                <strong>{impact.name}</strong>
                                <input
                                    className={field}
                                    autoComplete="off"
                                    disabled={saving}
                                    value={name}
                                    onChange={(e) => setName(e.target.value)}
                                />
                            </label>
                        )}
                    </>
                )}
                {!ready && !error && (
                    <p role="status">{t('正在核对两端的分组和 Key…', 'Checking group and key ownership…')}</p>
                )}
                {error && (
                    <p role="alert" className="rounded-lg bg-rose-100 p-3 text-rose-900">
                        {error}{' '}
                        <button
                            className="underline"
                            onClick={() => {
                                update(choice);
                                setRetry((x) => x + 1);
                            }}
                        >
                            {t('重新预览', 'Refresh preview')}
                        </button>
                    </p>
                )}
            </div>
            <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-slate-400/20 bg-inherit px-5 py-3">
                <button
                    disabled={saving}
                    className="min-h-11 rounded-lg border border-slate-400/40 px-4"
                    onClick={onClose}
                >
                    {t('取消', 'Cancel')}
                </button>
                <button
                    disabled={!canApply}
                    onClick={() => void submit()}
                    className="min-h-11 rounded-lg bg-rose-700 px-4 font-semibold text-white transition-colors hover:bg-rose-800 disabled:cursor-not-allowed disabled:opacity-45"
                >
                    {saving ? t('提交中…', 'Saving…') : t('确认删除分组', 'Confirm deletion')}
                </button>
            </footer>
        </dialog>
    );
}
