'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { intlLocale } from '@/lib/i18n';
import type { Locale } from '@/lib/locale';
import { BIZ_TZ_NAME } from '@/lib/time/biz-day';

type Direction = 'credit' | 'debit';

export interface PendingOperatingBalanceAdjustment {
    direction: Direction;
    amount_cny: string;
    reason: string;
    request_id: string;
}

interface Adjustment {
    id: string;
    direction: Direction;
    amount_cny: string;
    before_cny: string;
    after_cny: string;
    reason: string;
    operator: string;
    created_at: string;
}

interface Balance {
    balance_cny: string;
    reserved_cny: string;
    available_cny: string;
    adjustments: Adjustment[];
}

function getTexts(locale: Locale) {
    return locale === 'en'
        ? {
              title: 'Operating balance',
              available: 'Available',
              reserved: 'Reserved for requests',
              posted: 'Posted balance',
              direction: 'Adjustment type',
              credit: 'Increase',
              debit: 'Decrease',
              amount: 'Amount (CNY)',
              reason: 'Reason',
              loading: 'Loading operating balance…',
              loadFailed: 'Unable to load the operating balance.',
              submitFailed: 'Unable to confirm this adjustment. Retry with the same details.',
              invalidAmount: 'Enter a positive amount with up to 8 decimal places.',
              invalidReason: 'Enter a reason for this adjustment.',
              insufficient: 'The available balance is too low for this deduction.',
              conflict: 'This submission was already used for another adjustment. Reload the balance and try again.',
              balanceLimit: 'This amount would exceed the maximum balance.',
              sessionExpired: 'Your session has expired. Sign in again.',
              confirmCredit: 'Confirm increase',
              confirmDebit: 'Confirm decrease',
              saving: 'Applying…',
              saved: 'Balance adjusted.',
              close: 'Close',
              history: 'Recent adjustments',
              noHistory: 'No manual adjustments yet.',
              operator: 'Operator',
              beforeAfter: 'Balance before and after',
              debitHint: 'Deductions can use the available balance only.',
          }
        : {
              title: '运营余额',
              available: '可用余额',
              reserved: '调用预留',
              posted: '已入账余额',
              direction: '调整方式',
              credit: '增加',
              debit: '扣减',
              amount: '金额（元）',
              reason: '调整原因',
              loading: '正在读取运营余额…',
              loadFailed: '运营余额加载失败。',
              submitFailed: '暂时无法确认调整结果，请用相同内容重试。',
              invalidAmount: '请输入大于 0 的金额，最多 8 位小数。',
              invalidReason: '请填写调整原因。',
              insufficient: '可用余额不足，无法扣减该金额。',
              conflict: '该提交已用于另一笔调整，请重新打开余额后重试。',
              balanceLimit: '调整后的余额将超过上限。',
              sessionExpired: '登录已过期，请重新登录。',
              confirmCredit: '确认增加',
              confirmDebit: '确认扣减',
              saving: '正在提交…',
              saved: '余额已调整。',
              close: '关闭',
              history: '最近调整记录',
              noHistory: '暂无手动调整记录。',
              operator: '操作人',
              beforeAfter: '调整前后余额',
              debitHint: '扣减金额最多为当前可用余额。',
          };
}

export function PartnerOperatingBalanceDialog({
    tenantId,
    brandName,
    locale,
    isDark,
    pendingAdjustment,
    onPendingAdjustment,
    onClose,
}: {
    tenantId: string;
    brandName: string;
    locale: Locale;
    isDark: boolean;
    pendingAdjustment: PendingOperatingBalanceAdjustment | undefined;
    onPendingAdjustment: (adjustment: PendingOperatingBalanceAdjustment | undefined) => void;
    onClose: () => void;
}) {
    const titleId = useId();
    const descriptionId = useId();
    const dialog = useRef<HTMLDialogElement>(null);
    const submitting = useRef(false);
    const [balance, setBalance] = useState<Balance | null>(null);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [direction, setDirection] = useState<Direction>(pendingAdjustment?.direction ?? 'credit');
    const [amount, setAmount] = useState(pendingAdjustment?.amount_cny ?? '');
    const [reason, setReason] = useState(pendingAdjustment?.reason ?? '');
    const [error, setError] = useState('');
    const [saved, setSaved] = useState(false);
    const endpoint = `/api/admin/tenants/${tenantId}/operating-balance`;
    const t = getTexts(locale);

    useEffect(() => {
        const element = dialog.current;
        const trigger = document.activeElement;
        element?.showModal();
        return () => {
            element?.close();
            if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
        };
    }, []);

    useEffect(() => {
        const controller = new AbortController();
        async function load() {
            try {
                const response = await fetch(endpoint, { cache: 'no-store', signal: controller.signal });
                if (!response.ok) {
                    setError(response.status === 401 ? t.sessionExpired : t.loadFailed);
                    return;
                }
                setBalance(await response.json());
            } catch {
                if (!controller.signal.aborted) setError(t.loadFailed);
            } finally {
                if (!controller.signal.aborted) setLoading(false);
            }
        }
        void load();
        return () => controller.abort();
    }, [endpoint, t.loadFailed, t.sessionExpired]);

    async function adjust(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (submitting.current || !balance) return;
        setError('');
        setSaved(false);
        const amountInput = amount.trim();
        const normalizedReason = reason.trim();
        if (!/^(?:0|[1-9]\d{0,15})(?:\.\d{1,8})?$/.test(amountInput) || Number(amountInput) <= 0) {
            setError(t.invalidAmount);
            return;
        }
        if (!normalizedReason) {
            setError(t.invalidReason);
            return;
        }
        const amountCny = amountInput.includes('.') ? amountInput.replace(/0+$/, '').replace(/\.$/, '') : amountInput;
        const matchesPending =
            pendingAdjustment?.direction === direction &&
            pendingAdjustment.amount_cny === amountCny &&
            pendingAdjustment.reason === normalizedReason;
        submitting.current = true;
        setSaving(true);
        try {
            const adjustment = matchesPending
                ? pendingAdjustment
                : { direction, amount_cny: amountCny, reason: normalizedReason, request_id: crypto.randomUUID() };
            onPendingAdjustment(adjustment);
            const response = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(adjustment),
                signal: AbortSignal.timeout(15_000),
            });
            const data = await response.json();
            if (!response.ok) {
                const errors: Record<string, string> = {
                    insufficient_available: t.insufficient,
                    request_conflict: t.conflict,
                    balance_limit: t.balanceLimit,
                };
                const message = Object.hasOwn(errors, data.error) ? errors[data.error] : data.message;
                setError(response.status === 401 ? t.sessionExpired : (message ?? t.submitFailed));
                return;
            }
            setBalance(data);
            onPendingAdjustment(undefined);
            setAmount('');
            setReason('');
            setSaved(true);
        } catch {
            setError(t.submitFailed);
        } finally {
            submitting.current = false;
            setSaving(false);
        }
    }

    const muted = isDark ? 'text-slate-300' : 'text-slate-600';
    const panel = isDark ? 'border-slate-700 bg-slate-900/30' : 'border-slate-200 bg-slate-50';
    const input = `mt-1 block min-h-11 w-full rounded-lg border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500/50 ${isDark ? 'border-slate-600 bg-slate-700 text-slate-100' : 'border-slate-300 bg-white text-slate-900'}`;
    const date = new Intl.DateTimeFormat(intlLocale(locale), {
        timeZone: BIZ_TZ_NAME,
        dateStyle: 'short',
        timeStyle: 'medium',
    });

    return (
        <dialog
            ref={dialog}
            aria-labelledby={titleId}
            aria-describedby={descriptionId}
            onCancel={(event) => {
                event.preventDefault();
                if (!submitting.current) onClose();
            }}
            className={`m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-2xl overflow-y-auto rounded-2xl border p-0 shadow-2xl backdrop:bg-black/60 ${isDark ? 'border-slate-700 bg-slate-800 text-slate-100' : 'border-slate-200 bg-white text-slate-900'}`}
        >
            <div className="space-y-5 p-5 sm:p-6">
                <header className="flex items-start justify-between gap-3">
                    <div>
                        <h2 id={titleId} className="text-xl font-semibold">
                            {t.title}
                        </h2>
                        <p id={descriptionId} className={`mt-1 text-sm ${muted}`}>
                            {brandName}
                        </p>
                    </div>
                    <button
                        type="button"
                        disabled={saving}
                        onClick={() => {
                            if (!submitting.current) onClose();
                        }}
                        className={`min-h-11 rounded-lg border px-4 py-2 text-sm font-medium disabled:opacity-50 ${isDark ? 'border-slate-600 hover:bg-slate-700' : 'border-slate-300 hover:bg-slate-50'}`}
                    >
                        {t.close}
                    </button>
                </header>
                {error && (
                    <p
                        role="alert"
                        className={`rounded-lg border p-3 text-sm ${isDark ? 'border-red-700 bg-red-950/40 text-red-200' : 'border-red-200 bg-red-50 text-red-700'}`}
                    >
                        {error}
                    </p>
                )}
                {saved && (
                    <p role="status" className={`text-sm ${isDark ? 'text-emerald-300' : 'text-emerald-700'}`}>
                        {t.saved}
                    </p>
                )}
                {loading && <p role="status">{t.loading}</p>}
                {balance && (
                    <>
                        <dl className="grid gap-2 sm:grid-cols-3">
                            {[
                                [t.available, balance.available_cny],
                                [t.reserved, balance.reserved_cny],
                                [t.posted, balance.balance_cny],
                            ].map(([label, value]) => (
                                <div key={label} className={`rounded-lg border p-3 ${panel}`}>
                                    <dt className={`text-xs ${muted}`}>{label}</dt>
                                    <dd className="mt-1 break-all text-lg font-semibold tabular-nums">¥{value}</dd>
                                </div>
                            ))}
                        </dl>
                        <form onSubmit={adjust}>
                            <fieldset disabled={saving} className="space-y-3">
                                <div className="grid gap-3 sm:grid-cols-2">
                                    <label className="block text-sm font-medium">
                                        {t.direction}
                                        <select
                                            className={input}
                                            value={direction}
                                            onChange={(event) =>
                                                setDirection(event.target.value === 'debit' ? 'debit' : 'credit')
                                            }
                                        >
                                            <option value="credit">{t.credit}</option>
                                            <option value="debit">{t.debit}</option>
                                        </select>
                                    </label>
                                    <label className="block text-sm font-medium">
                                        {t.amount}
                                        <input
                                            className={input}
                                            type="text"
                                            inputMode="decimal"
                                            required
                                            maxLength={25}
                                            value={amount}
                                            onChange={(event) => setAmount(event.target.value)}
                                        />
                                    </label>
                                </div>
                                {direction === 'debit' && <p className={`text-xs ${muted}`}>{t.debitHint}</p>}
                                <label className="block text-sm font-medium">
                                    {t.reason}
                                    <textarea
                                        className={input}
                                        rows={2}
                                        required
                                        maxLength={200}
                                        value={reason}
                                        onChange={(event) => setReason(event.target.value)}
                                    />
                                </label>
                                <div className="flex justify-end">
                                    <button
                                        type="submit"
                                        className={`min-h-11 rounded-lg px-4 text-sm font-medium text-white disabled:opacity-50 ${direction === 'debit' ? 'bg-red-700 hover:bg-red-800' : 'bg-emerald-700 hover:bg-emerald-800'}`}
                                    >
                                        {saving ? t.saving : direction === 'credit' ? t.confirmCredit : t.confirmDebit}
                                    </button>
                                </div>
                            </fieldset>
                        </form>
                        <section className="space-y-2">
                            <h3 className="text-sm font-semibold">{t.history}</h3>
                            {balance.adjustments.length ? (
                                <ul className="space-y-2">
                                    {balance.adjustments.map((entry) => (
                                        <li key={entry.id} className={`rounded-lg border p-3 text-sm ${panel}`}>
                                            <div className="flex flex-wrap items-baseline justify-between gap-2">
                                                <span className="font-semibold tabular-nums">
                                                    {entry.direction === 'credit' ? `${t.credit} +` : `${t.debit} −`}¥
                                                    {entry.amount_cny}
                                                </span>
                                                <time dateTime={entry.created_at} className={`text-xs ${muted}`}>
                                                    {date.format(new Date(entry.created_at))}
                                                </time>
                                            </div>
                                            <p className="my-1 whitespace-pre-wrap break-words">{entry.reason}</p>
                                            <dl className={`space-y-1 break-all text-xs ${muted}`}>
                                                <div className="flex flex-wrap gap-x-2">
                                                    <dt>{t.beforeAfter}</dt>
                                                    <dd className="tabular-nums">
                                                        ¥{entry.before_cny} → ¥{entry.after_cny}
                                                    </dd>
                                                </div>
                                                <div className="flex flex-wrap gap-x-2">
                                                    <dt>{t.operator}</dt>
                                                    <dd>{entry.operator}</dd>
                                                </div>
                                            </dl>
                                        </li>
                                    ))}
                                </ul>
                            ) : (
                                <p className={`text-sm ${muted}`}>{t.noHistory}</p>
                            )}
                        </section>
                    </>
                )}
            </div>
        </dialog>
    );
}
