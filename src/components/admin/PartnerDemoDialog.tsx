'use client';

import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { defineMessages, intlLocale, type Locale } from '@/lib/i18n';
import { demoModelNames, simulateDemo } from '@/lib/partner/demo-simulation';
import {
    defaultDemoConfig,
    type DemoAction,
    type DemoConfig,
    type DemoInfo,
    type DemoModel,
    type DemoStatus,
} from '@/lib/partner/demo-types';
import { BIZ_TZ_NAME } from '@/lib/time/biz-day';

const messages = defineMessages(
    {
        title: '演示模式',
        status: { off: '未开启', running: '运行中', paused: '已暂停', expired: '已到期' },
        expires: '到期时间（北京时间）',
        scope: '仅此代理的经营概览、客户、流水和运营余额显示“示例数据”标识。代理无法切换到真实账目。模拟不会调用模型或扣除真实余额。',
        manual: '模拟一笔',
        customer: '虚拟客户',
        model: '调用模型',
        preview: '本次模拟使用已保存的配置，保留未保存的修改。',
        insufficient: '虚拟余额不足，本次未扣款。',
        charged: (retail: string, cost: string, profit: string) =>
            `客户扣款 ${retail}，运营扣款 ${cost}，利润 ${profit}`,
        manualLimit: '手动模拟已达上限，重置演示后可继续。',
        suspended: '此租户已暂停，恢复租户后才能开启或修改演示。',
        customers: '虚拟客户数',
        initialBalance: '初始运营余额（元）',
        historyDays: '历史天数',
        durationDays: '有效期（天）',
        dailyMin: '每日消费目标下限（元）',
        dailyMax: '每日消费目标上限（元）',
        intervalMin: '最短调用间隔（秒）',
        intervalMax: '最长调用间隔（秒）',
        models: '模拟模型',
        types: { text: '文本', image: '图片', video: '视频' },
        limits: '每日自动模拟最多 3,000 笔。实际消费取决于调用间隔和可用余额。',
        invalidRange: '请检查每日消费目标和调用间隔，下限不能超过上限。',
        noModels: '请至少选择一类模型。',
        configure: '开启演示',
        change: '应用新配置',
        pause: '暂停自动模拟',
        resume: '继续自动模拟',
        reset: '重置演示',
        disable: '关闭演示',
        confirm: {
            configure: '将按新配置重新生成演示数据、启动模拟并重新计算有效期。确认继续？',
            reset: '将按已保存的配置重新生成演示数据。暂停状态和到期时间保持不变。确认重置？',
            disable: '将结束演示，代理看板恢复显示实时账目。确认关闭？',
        },
        discard: '尚未保存的配置将被丢弃。确认继续？',
        loading: '正在读取演示配置…',
        saving: '正在更新…',
        saved: '演示状态已更新。',
        close: '关闭窗口',
        conflict: '演示状态已变化，请重新打开窗口查看最新配置。',
        signIn: '请重新登录超级管理员账号。',
        failed: '暂时无法确认演示状态，请重新打开窗口核对。',
    },
    {
        title: 'Demo mode',
        status: { off: 'Off', running: 'Running', paused: 'Paused', expired: 'Expired' },
        expires: 'Expiry (Beijing time)',
        scope: 'Only this partner’s overview, customers, activity and operating balance show the “Sample data” label. The partner cannot switch to live records. No model calls or real charges occur in the demo.',
        manual: 'Simulate call',
        customer: 'Simulated customer',
        model: 'Model',
        preview: 'This call uses the saved settings and keeps your unsaved changes.',
        insufficient: 'Insufficient simulated funds. No charge.',
        charged: (retail: string, cost: string, profit: string) =>
            `Customer charge ${retail} · Operating cost ${cost} · Profit ${profit}`,
        manualLimit: 'Manual call limit reached. Reset the demo to continue.',
        suspended: 'Reactivate this tenant to start or edit the demo.',
        customers: 'Simulated customers',
        initialBalance: 'Opening balance (CNY)',
        historyDays: 'Days of history',
        durationDays: 'Duration (days)',
        dailyMin: 'Minimum daily target (CNY)',
        dailyMax: 'Maximum daily target (CNY)',
        intervalMin: 'Shortest interval (seconds)',
        intervalMax: 'Longest interval (seconds)',
        models: 'Model types',
        types: { text: 'Text', image: 'Image', video: 'Video' },
        limits: 'Up to 3,000 automatic calls per day. Spending depends on the interval and available balance.',
        invalidRange: 'The minimum daily target and interval must each be at or below their maximum.',
        noModels: 'Choose at least one model type.',
        configure: 'Start demo',
        change: 'Apply settings',
        pause: 'Pause auto calls',
        resume: 'Resume auto calls',
        reset: 'Reset demo',
        disable: 'End demo',
        confirm: {
            configure: 'Rebuild demo data with these settings, start the simulation and restart the expiry period?',
            reset: 'Rebuild demo data with the saved settings? The current pause state and expiry time will remain unchanged.',
            disable: 'End the demo and show live records on the partner dashboard?',
        },
        discard: 'Discard unsaved changes and continue?',
        loading: 'Loading demo settings…',
        saving: 'Updating…',
        saved: 'Demo status updated.',
        close: 'Close',
        conflict: 'The demo status changed. Reopen this dialog to see the latest settings.',
        signIn: 'Sign in again as a superadmin.',
        failed: 'Unable to verify demo status. Reopen this dialog to check.',
    },
);

export function partnerDemoLabel(locale: Locale, status: DemoStatus) {
    const t = messages[locale];
    return `${t.title} · ${t.status[status]}`;
}

const modelTypes: DemoModel[] = ['text', 'image', 'video'];
const fields = [
    ['customers', 1, 500],
    ['initialBalance', 1, 10_000_000],
    ['historyDays', 0, 30],
    ['durationDays', 1, 30],
    ['dailyMin', 1, 100_000],
    ['dailyMax', 1, 100_000],
    ['intervalMin', 5, 3_600],
    ['intervalMax', 5, 3_600],
] as const;

export function readDemoConfig(form: FormData, locale: Locale): DemoConfig | string {
    const selected = form.getAll('models');
    const config = { ...defaultDemoConfig, models: modelTypes.filter((type) => selected.includes(type)) };
    for (const [name, min, max] of fields) {
        const value = Number(form.get(name) || NaN);
        if (!Number.isInteger(value) || value < min || value > max) return `${messages[locale][name]} · ${min}–${max}`;
        config[name] = value;
    }
    if (!config.models.length) return messages[locale].noModels;
    if (config.dailyMin > config.dailyMax || config.intervalMin > config.intervalMax)
        return messages[locale].invalidRange;
    return config;
}

export async function requestDemo(
    tenantId: string,
    locale: Locale,
    signal: AbortSignal,
    change?: DemoAction,
): Promise<DemoInfo> {
    const t = messages[locale];
    const response = await fetch(`/api/admin/tenants/${encodeURIComponent(tenantId)}/demo`, {
        method: change ? 'PUT' : 'GET',
        cache: 'no-store',
        signal,
        ...(change && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) }),
    }).catch(() => null);
    if (response?.status === 429 && change?.action === 'manual') throw new Error(t.manualLimit);
    if (response?.status === 409) throw new Error(t.conflict);
    if (response?.status === 401 || response?.status === 403) throw new Error(t.signIn);
    if (!response?.ok) throw new Error(t.failed);
    const info: DemoInfo | null = await response.json().catch(() => null);
    if (
        !info ||
        !Number.isInteger(info.revision) ||
        !Number.isFinite(info.now) ||
        !Object.hasOwn(t.status, info.status) ||
        (info.status !== 'off' &&
            (!Array.isArray(info.session?.config?.models) ||
                !Array.isArray(info.session.manual) ||
                !Array.isArray(info.session.pauses) ||
                !Number.isInteger(info.session.seed) ||
                !Number.isFinite(new Date(info.session.expiresAt).getTime())))
    ) {
        throw new Error(t.failed);
    }
    if (change?.action === 'manual') {
        const entry = info.session?.manual.at(-1);
        if (
            info.session?.seed !== change.seed ||
            info.revision !== change.revision + 1 ||
            entry?.at !== info.now ||
            entry.customerId !== change.customerId ||
            entry.model !== change.model
        )
            throw new Error(t.failed);
    }
    return info;
}

type ManualAction = Extract<DemoAction, { action: 'manual' }>;

function inputClass(isDark: boolean) {
    return `mt-1 block min-h-10 w-full rounded-lg border px-3 py-2 text-sm tabular-nums focus:ring-2 focus:ring-emerald-500/50 ${isDark ? 'border-slate-600 bg-slate-700 text-slate-100' : 'border-slate-300 bg-white text-slate-900'}`;
}

function money(fen: number) {
    return '¥' + (fen / 100).toFixed(2);
}

export function ManualDemoForm({
    info,
    locale,
    isDark,
    saving,
    dirty,
    submitted,
    onCall,
}: {
    info: DemoInfo;
    locale: Locale;
    isDark: boolean;
    saving: boolean;
    dirty: boolean;
    submitted: boolean;
    onCall: (change: ManualAction) => void;
}) {
    const t = messages[locale];
    const session = info.status === 'running' || info.status === 'paused' ? info.session : null;
    const ledger = useMemo(() => session && simulateDemo(session, info.now), [session, info.now]);
    if (!session || !ledger) return null;
    const last = submitted ? ledger.events.at(-1) : null;
    const result =
        last?.kind === 'consume'
            ? t.charged(money(last.retail), money(last.cost), money(last.retail - last.cost))
            : last?.kind === 'failed'
              ? t.insufficient
              : '';
    const input = inputClass(isDark);

    return (
        <form
            key={session.seed}
            className={`mt-4 border-t pt-4 ${isDark ? 'border-slate-600' : 'border-slate-200'}`}
            onSubmit={(event) => {
                event.preventDefault();
                const data = new FormData(event.currentTarget);
                const customerId = Number(data.get('customerId'));
                const model = session.config.models.find((type) => type === data.get('model'));
                if (!model || !ledger.customers[customerId - 1]) return;
                onCall({ action: 'manual', revision: info.revision, seed: session.seed, customerId, model });
            }}
        >
            <fieldset disabled={saving} className="grid min-w-0 items-end gap-3 sm:grid-cols-[1.2fr_1fr_auto]">
                <label className="min-w-0 font-medium">
                    {t.customer}
                    <select className={input} name="customerId">
                        {ledger.customers.map((customer) => (
                            <option key={customer.id} value={customer.id}>
                                {customer.name} · {money(customer.balance)}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="min-w-0 font-medium">
                    {t.model}
                    <select className={input} name="model">
                        {session.config.models.map((type) => (
                            <option key={type} value={type}>
                                {demoModelNames[type]}
                            </option>
                        ))}
                    </select>
                </label>
                <button
                    type="submit"
                    className="min-h-10 rounded-lg bg-emerald-700 px-4 py-2 font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
                >
                    {t.manual}
                </button>
            </fieldset>
            {dirty && <p className={`mt-2 text-xs ${isDark ? 'text-slate-300' : 'text-slate-600'}`}>{t.preview}</p>}
            {result && last && (
                <p role="status" className="mt-2 text-sm tabular-nums">
                    {ledger.customers[last.customerId - 1].name} · {last.model} · {result}
                </p>
            )}
        </form>
    );
}

interface Props {
    tenantId: string;
    brandName: string;
    active: boolean;
    locale: Locale;
    isDark: boolean;
    onStatus: (tenantId: string, status: DemoStatus) => void;
    onClose: () => void;
}

export function PartnerDemoDialog({ tenantId, brandName, active, locale, isDark, onStatus, onClose }: Props) {
    const title = useId();
    const dialog = useRef<HTMLDialogElement>(null);
    const submitting = useRef(false);
    const [info, setInfo] = useState<DemoInfo | null>(null);
    const [dirty, setDirty] = useState(false);
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState<DemoAction['action'] | null>(null);
    const [error, setError] = useState('');
    const t = messages[locale];

    useEffect(() => {
        const element = dialog.current;
        element?.showModal();
        const controller = new AbortController();
        requestDemo(tenantId, locale, controller.signal)
            .then((data) => {
                if (controller.signal.aborted) return;
                setInfo(data);
                onStatus(tenantId, data.status);
            })
            .catch((reason: Error) => {
                if (!controller.signal.aborted) setError(reason.message);
            });
        return () => {
            controller.abort();
            element?.close();
        };
    }, [tenantId, locale, onStatus]);

    async function update(change: DemoAction) {
        if (submitting.current) return;
        const { action } = change;
        const replacesSession = action === 'configure' || action === 'disable' || action === 'reset';
        const warning = replacesSession ? t.confirm[action] : '';
        const discard = dirty && replacesSession && action !== 'configure' ? t.discard : '';
        if ((warning || discard) && !window.confirm([brandName, warning, discard].filter(Boolean).join('\n'))) return;
        submitting.current = true;
        setSaving(true);
        setError('');
        setSaved(null);
        try {
            const data = await requestDemo(tenantId, locale, AbortSignal.timeout(15000), change);
            setInfo(data);
            if (replacesSession) setDirty(false);
            setSaved(action);
            onStatus(tenantId, data.status);
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : t.failed);
        } finally {
            submitting.current = false;
            setSaving(false);
        }
    }

    function configure(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!info) return;
        const config = readDemoConfig(new FormData(event.currentTarget), locale);
        if (typeof config === 'string') return setError(config);
        void update({ action: 'configure', revision: info.revision, config });
    }

    const inUse = info?.status === 'running' || info?.status === 'paused';
    const config = info?.session?.config ?? defaultDemoConfig;
    const muted = isDark ? 'text-slate-300' : 'text-slate-600';
    const button = `min-h-10 rounded-lg border px-3 py-2 text-sm font-medium disabled:opacity-50 ${isDark ? 'border-slate-600 hover:bg-slate-700' : 'border-slate-300 hover:bg-slate-50'}`;
    const input = inputClass(isDark);

    return (
        <dialog
            ref={dialog}
            aria-labelledby={title}
            onCancel={(event) => {
                event.preventDefault();
                if (!submitting.current) onClose();
            }}
            className={`m-auto max-h-[92dvh] w-[calc(100%-2rem)] max-w-2xl overflow-y-auto rounded-2xl border p-5 text-sm shadow-2xl backdrop:bg-black/60 sm:p-6 ${isDark ? 'border-slate-700 bg-slate-800 text-slate-100' : 'border-slate-200 bg-white text-slate-900'}`}
        >
            <header className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <h2 id={title} className="text-xl font-semibold">
                        {info ? partnerDemoLabel(locale, info.status) : t.title}
                    </h2>
                    <p className="mt-1 break-words font-medium">{brandName}</p>
                    {info?.session && (
                        <p className={`mt-1 text-xs ${muted}`}>
                            {t.expires} ·{' '}
                            {new Intl.DateTimeFormat(intlLocale(locale), {
                                timeZone: BIZ_TZ_NAME,
                                dateStyle: 'medium',
                                timeStyle: 'short',
                            }).format(info.session.expiresAt)}
                        </p>
                    )}
                </div>
                <button className={`${button} shrink-0`} type="button" onClick={onClose} disabled={saving}>
                    {t.close}
                </button>
            </header>
            <p
                className={`my-4 rounded-lg p-3 leading-6 ${isDark ? 'bg-sky-950 text-sky-100' : 'bg-sky-50 text-sky-900'}`}
            >
                {t.scope}
            </p>
            {!active && <p className={muted}>{t.suspended}</p>}
            {!info && !error && <p role="status">{t.loading}</p>}
            {info && (
                <form
                    key={info.session?.seed ?? 'off'}
                    onSubmit={configure}
                    onChange={() => {
                        setSaved(null);
                        setError('');
                        setDirty(true);
                    }}
                >
                    {active && (
                        <fieldset disabled={saving} className="space-y-3">
                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                {fields.map(([name, min, max]) => (
                                    <label key={name} className="min-w-0 font-medium">
                                        {t[name]}
                                        <input
                                            className={input}
                                            type="number"
                                            required
                                            name={name}
                                            min={min}
                                            max={max}
                                            step={1}
                                            defaultValue={config[name]}
                                        />
                                    </label>
                                ))}
                            </div>
                            <div className="flex flex-wrap items-center gap-x-5">
                                <span className="font-medium">{t.models}</span>
                                {modelTypes.map((type) => (
                                    <label key={type} className="flex min-h-10 items-center gap-2">
                                        <input
                                            type="checkbox"
                                            name="models"
                                            value={type}
                                            defaultChecked={config.models.includes(type)}
                                            className="size-4 accent-emerald-700"
                                        />
                                        {t.types[type]}
                                    </label>
                                ))}
                            </div>
                            <p className={`text-xs ${muted}`}>{t.limits}</p>
                        </fieldset>
                    )}
                    <div className="mt-5 flex flex-wrap items-center gap-2">
                        {inUse && active && (
                            <>
                                <button
                                    type="button"
                                    className={button}
                                    disabled={saving}
                                    onClick={() =>
                                        update({
                                            action: info.status === 'paused' ? 'resume' : 'pause',
                                            revision: info.revision,
                                        })
                                    }
                                >
                                    {info.status === 'paused' ? t.resume : t.pause}
                                </button>
                                <button
                                    type="button"
                                    className={button}
                                    disabled={saving}
                                    onClick={() => update({ action: 'reset', revision: info.revision })}
                                >
                                    {t.reset}
                                </button>
                            </>
                        )}
                        {inUse && (
                            <button
                                type="button"
                                className={`${button} ${isDark ? 'text-red-300' : 'text-red-700'}`}
                                disabled={saving}
                                onClick={() => update({ action: 'disable', revision: info.revision })}
                            >
                                {t.disable}
                            </button>
                        )}
                        {active && (
                            <button
                                type="submit"
                                disabled={saving || (inUse && !dirty)}
                                className="ml-auto min-h-10 rounded-lg bg-emerald-700 px-4 py-2 font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
                            >
                                {inUse ? t.change : t.configure}
                            </button>
                        )}
                    </div>
                </form>
            )}
            {info && active && inUse && (
                <ManualDemoForm
                    info={info}
                    locale={locale}
                    isDark={isDark}
                    saving={saving}
                    dirty={dirty}
                    submitted={saved === 'manual'}
                    onCall={update}
                />
            )}
            {error && (
                <p role="alert" className={`mt-3 ${isDark ? 'text-red-300' : 'text-red-700'}`}>
                    {error}
                </p>
            )}
            {(saving || (saved && saved !== 'manual')) && (
                <p role="status" className={`mt-3 ${isDark ? 'text-emerald-300' : 'text-emerald-700'}`}>
                    {saving ? t.saving : t.saved}
                </p>
            )}
        </dialog>
    );
}
