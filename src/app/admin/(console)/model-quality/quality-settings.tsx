'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { ArrowUpRight, Play, RefreshCw } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { BillingGroupLabel } from '@/components/admin/BillingGroupLabel';
import { BillingGroupSelect } from '@/components/admin/BillingGroupSelect';
import { Button } from '@/components/ui/Button';
import { FormError } from '@/components/ui/FormError';
import { intlLocale, pickMessages, type Locale } from '@/lib/i18n';
import { DEFAULT_QUALITY_INTERVAL_MINUTES, QUALITY_INTERVAL_MINUTES } from '@/lib/model-quality/types';
import { ProbeSettingsPanel } from './probe-settings';
import { qualityMessages } from '@/app/models/quality/messages';

type Target = {
    groupId: string;
    groupLabel: string;
    newapiGroup?: string;
    modelId: string;
    modelSlug: string;
    modelLabel: string;
    protocol: string;
};
type Item = Target & {
    id: string;
    enabled: boolean;
    intervalMinutes: number;
    eligible: boolean;
    latestRun?: { state: keyof (typeof qualityMessages)['zh']['states']; scheduledAt: string } | null;
};
type MonitoringDraft = { enabled: boolean; accountId: string | null };
type DashboardData = {
    publicVisible: boolean;
    workerEnabled: boolean;
    monitorAccountReady: boolean;
    monitoring: MonitoringDraft & { accounts: { id: string; label: string }[] };
    items: Item[];
    targets: Target[];
};
type Draft = {
    groupId: string;
    modelId: string;
    enabled: boolean;
    intervalMinutes: number;
};

const ENDPOINT = '/api/admin/model-quality';
const EMPTY: Draft = {
    groupId: '',
    modelId: '',
    enabled: false,
    intervalMinutes: DEFAULT_QUALITY_INTERVAL_MINUTES,
};
const INTERVAL_FORMAT = {
    minute: { divisor: 1, unit: 'minute' },
    hour: { divisor: 60, unit: 'hour' },
    day: { divisor: 1440, unit: 'day' },
} as const;
const COPY = {
    zh: {
        intro: '按客户分组与模型配置定时抽样。',
        monitoring: '检测执行设置',
        workerOn: '检测执行已启用',
        workerOff: '检测执行已关闭',
        accountReady: '专用检测账号已就绪',
        accountUnavailable: '专用检测账号未就绪',
        monitorAccount: '专用检测账号',
        chooseAccount: '选择检测账号',
        unavailableAccount: '已绑定的账号不可用',
        noAccounts: '当前没有符合条件的检测账号。',
        accountRequired: '请先选择一个可用的检测账号。',
        toggleMonitoring: '启用检测执行',
        monitoringHint: '检测请求使用所选账号的余额，已开启定时检测的配置会按各自周期运行。',
        saveMonitoring: '保存执行设置',
        monitoringSaved: '执行设置已保存。',
        monitoringSaveFailed: '暂时无法保存执行设置，请稍后重试。',
        deploymentDisabled: '当前部署已关闭检测执行。你仍可保存账号绑定和暂停检测。',
        confirmEnable: '启用后，多个计划可能调用真实模型，并从所选账号扣费。确定启用检测？',
        confirmChangeAccount: '切换后，后续检测请求将从新账号扣费，可能有多个计划运行。确定切换账号？',
        temporaryKey: '每轮自动创建一把仅用于所选分组和模型的临时 API Key，检测结束后自动删除。',
        customerView: '查看客户看板',
        visibility: '看板可见性',
        publicVisible: '在用户端显示',
        visibilitySaving: '正在保存看板可见性…',
        visibilityShown: '看板已在用户端显示。',
        visibilityHidden: '看板已在用户端隐藏。',
        visibilitySaveFailed: '无法保存看板可见性，请重试。',
        editHeading: '编辑检测配置',
        createHeading: '添加检测配置',
        configured: '已配置的检测',
        group: '分组',
        chooseGroup: '选择分组',
        model: '模型',
        chooseModel: '选择模型',
        interval: '检测周期',
        schedule: '启用定时检测',
        scheduleHint: '执行关闭期间可以先保存配置。开启执行并绑定专用检测账号后，才会开始检测。',
        scheduled: '定时检测已开启',
        waiting: '已加入计划，等待检测就绪',
        paused: '定时检测已暂停',
        save: '保存配置',
        cancel: '取消编辑',
        saved: '检测配置已保存。',
        saveFailed: '无法保存检测配置。请检查分组、模型和检测周期。',
        loadFailed: '暂时无法读取检测配置。',
        forbidden: '此操作需要超级管理员权限。',
        empty: '暂无检测配置。',
        edit: '编辑',
        run: '检测一轮',
        accepted: '手动检测已受理，正在排队或执行。',
        inProgress: '已有手动检测在排队或执行。',
        runFailed: '未能加入检测队列。请检查执行开关和检测配置。',
        ineligible: '当前分组或模型不可用，请检查配置。',
    },
    en: {
        intro: 'Schedule samples by customer group and model.',
        monitoring: 'Monitoring settings',
        workerOn: 'Quality check execution is enabled',
        workerOff: 'Quality check execution is disabled',
        accountReady: 'The dedicated monitoring account is ready',
        accountUnavailable: 'The dedicated monitoring account is unavailable',
        monitorAccount: 'Dedicated monitoring account',
        chooseAccount: 'Choose a monitoring account',
        unavailableAccount: 'The bound account is unavailable',
        noAccounts: 'No eligible monitoring accounts are available.',
        accountRequired: 'Choose an eligible monitoring account first.',
        toggleMonitoring: 'Enable quality check execution',
        monitoringHint: 'Checks use the selected account balance. Enabled schedules run at their configured intervals.',
        saveMonitoring: 'Save monitoring settings',
        monitoringSaved: 'Monitoring settings saved.',
        monitoringSaveFailed: 'Unable to save monitoring settings. Try again shortly.',
        deploymentDisabled:
            'This deployment disables check execution. You can still save an account or pause monitoring.',
        confirmEnable:
            'Enabling monitoring can run multiple schedules and bill real model requests to the selected account. Enable monitoring?',
        confirmChangeAccount:
            'Future checks will bill the new account and multiple schedules may run. Change the monitoring account?',
        temporaryKey:
            'Each round creates a temporary API key restricted to its group and model and deletes it when the round ends.',
        customerView: 'Open customer dashboard',
        visibility: 'Dashboard visibility',
        publicVisible: 'Show on the customer site',
        visibilitySaving: 'Saving dashboard visibility…',
        visibilityShown: 'The dashboard is now visible to customers.',
        visibilityHidden: 'The dashboard is now hidden from customers.',
        visibilitySaveFailed: 'Unable to save dashboard visibility. Try again.',
        editHeading: 'Edit check configuration',
        createHeading: 'Add check configuration',
        configured: 'Configured checks',
        group: 'Group',
        chooseGroup: 'Select a group',
        model: 'Model',
        chooseModel: 'Select a model',
        interval: 'Check interval',
        schedule: 'Enable scheduled checks',
        scheduleHint:
            'You can save configurations while execution is off. Checks start once execution is enabled and the monitoring account is ready.',
        scheduled: 'Schedule enabled',
        waiting: 'Scheduled, awaiting execution',
        paused: 'Schedule paused',
        save: 'Save configuration',
        cancel: 'Cancel editing',
        saved: 'Configuration saved.',
        saveFailed: 'Unable to save the configuration. Check the group, model, and interval.',
        loadFailed: 'Unable to load check configurations.',
        forbidden: 'This action requires superadmin access.',
        empty: 'No check configurations yet.',
        edit: 'Edit',
        run: 'Queue a round',
        accepted: 'Manual check accepted. It is queued or running.',
        inProgress: 'A manual check is already queued or running.',
        runFailed: 'Unable to queue a round. Check execution and configuration.',
        ineligible: 'This group or model is unavailable. Check the configuration.',
    },
};

function formatInterval(minutes: number, locale: Locale) {
    const { divisor, unit } =
        minutes === 1440 ? INTERVAL_FORMAT.day : minutes < 60 ? INTERVAL_FORMAT.minute : INTERVAL_FORMAT.hour;
    return new Intl.NumberFormat(intlLocale(locale), { style: 'unit', unit, unitDisplay: 'long' }).format(
        minutes / divisor,
    );
}

async function readDashboard(url: string): Promise<DashboardData> {
    const response = await fetch(url, { cache: 'no-store' });
    if (response.status === 401 || response.status === 403) throw new Error('forbidden');
    if (!response.ok) throw new Error('loadFailed');
    return response.json();
}

async function updateDashboard(method: 'PUT' | 'POST' | 'PATCH', payload: object) {
    return fetch(ENDPOINT, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });
}

export function QualitySettings({ locale }: { locale: Locale }) {
    const searchParams = useSearchParams();
    const dark = searchParams.get('theme') === 'dark';
    const t = pickMessages(COPY, locale);
    const m = pickMessages(qualityMessages, locale);
    const { data, error, mutate, isValidating } = useSWR<DashboardData, Error>(ENDPOINT, readDashboard, {
        refreshInterval: 30_000,
    });
    const [editingId, setEditingId] = useState<string | null>(null);
    const [draft, setDraft] = useState<Draft>(EMPTY);
    const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
    const [runFeedback, setRunFeedback] = useState<{ configId: string; text: string; error?: boolean }>();
    const [monitoringDraft, setMonitoringDraft] = useState<Partial<MonitoringDraft>>({});
    const [monitoringFeedback, setMonitoringFeedback] = useState<{ text: string; error?: boolean }>();
    const [visibilityFeedback, setVisibilityFeedback] = useState<{ text: string; error?: boolean }>();
    const [busy, setBusy] = useState<string | null>(null);
    const monitoring = data?.monitoring;
    const monitoringEnabled = monitoringDraft.enabled ?? monitoring?.enabled ?? false;
    const monitoringAccountId =
        monitoringDraft.accountId === undefined ? (monitoring?.accountId ?? null) : monitoringDraft.accountId;
    const accountEligible = monitoring?.accounts.some((account) => account.id === monitoringAccountId);
    const monitoringChanged =
        monitoring && (monitoringEnabled !== monitoring.enabled || monitoringAccountId !== monitoring.accountId);
    const groups = new Map(data?.targets.map((target) => [target.groupId, target]));
    const models = data?.targets.filter((target) => target.groupId === draft.groupId) ?? [];
    const selectedModel = models.find((model) => model.modelId === draft.modelId);
    const editing = data?.items.find((item) => item.id === editingId);
    const canRun = data?.workerEnabled && data.monitorAccountReady;
    const formatter = new Intl.DateTimeFormat(intlLocale(locale), {
        timeZone: 'Asia/Shanghai',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    });
    const panel = dark ? 'border-slate-700 bg-slate-800' : 'border-brand-border bg-surface';
    const muted = dark ? 'text-slate-300' : 'text-muted-ink';
    const inputStyle = dark
        ? 'border-slate-600 bg-slate-900 text-slate-100 focus-visible:outline-slate-300'
        : 'border-brand-border bg-surface text-ink focus-visible:outline-brand-accent';
    const selectStyle = `min-h-11 w-full appearance-auto rounded-lg border px-3 text-sm focus-visible:outline-2 disabled:opacity-60 ${inputStyle}`;
    const outlineButton = dark ? 'border-slate-600 bg-slate-900 text-slate-100 hover:bg-slate-700' : undefined;

    function edit(item: Item) {
        setFeedback(undefined);
        setEditingId(item.id);
        const { groupId, modelId, enabled, intervalMinutes } = item;
        setDraft({ groupId, modelId, enabled, intervalMinutes });
        document.getElementById('quality-config')?.focus();
    }

    async function saveVisibility(publicVisible: boolean) {
        if (!data || busy || publicVisible === data.publicVisible) return;
        setBusy('visibility');
        setVisibilityFeedback(undefined);
        try {
            const response = await updateDashboard('PATCH', { publicVisible });
            if (response.status === 401 || response.status === 403) {
                setVisibilityFeedback({ text: t.forbidden, error: true });
                return;
            }
            if (!response.ok) throw new Error('visibilitySaveFailed');
            await mutate((current) => current && { ...current, publicVisible }, { revalidate: false });
            setVisibilityFeedback({ text: publicVisible ? t.visibilityShown : t.visibilityHidden });
        } catch {
            setVisibilityFeedback({ text: t.visibilitySaveFailed, error: true });
        } finally {
            setBusy(null);
        }
    }

    async function saveMonitoring(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!monitoring || busy || !monitoringChanged || (monitoringEnabled && !accountEligible)) return;
        if (monitoringEnabled && (!monitoring.enabled || monitoringAccountId !== monitoring.accountId)) {
            const message = monitoring.enabled ? t.confirmChangeAccount : t.confirmEnable;
            if (!window.confirm(message)) return;
        }
        setBusy('monitoring');
        setMonitoringFeedback(undefined);
        try {
            const settings = { enabled: monitoringEnabled, accountId: monitoringAccountId };
            const response = await updateDashboard('PATCH', settings);
            if (response.status === 401 || response.status === 403) {
                setMonitoringFeedback({ text: t.forbidden, error: true });
                return;
            }
            if (response.status === 409) {
                const { error: code } = await response.json();
                if (code === 'quality_worker_disabled' || code === 'quality_monitor_account_unavailable') {
                    setMonitoringFeedback({
                        text: code === 'quality_worker_disabled' ? t.deploymentDisabled : t.accountUnavailable,
                        error: true,
                    });
                    void mutate();
                    return;
                }
            }
            if (!response.ok) throw new Error('monitoringSaveFailed');
            await mutate(
                (current) =>
                    current && {
                        ...current,
                        monitoring: { ...current.monitoring, ...settings },
                        workerEnabled: settings.enabled,
                        monitorAccountReady: Boolean(accountEligible),
                    },
                { revalidate: false },
            );
            setMonitoringDraft({});
            setMonitoringFeedback({ text: t.monitoringSaved });
            void mutate();
        } catch {
            setMonitoringFeedback({ text: t.monitoringSaveFailed, error: true });
        } finally {
            setBusy(null);
        }
    }

    async function save(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy) return;
        setBusy('save');
        setFeedback(undefined);
        try {
            const response = await updateDashboard('PUT', draft);
            if (response.status === 401 || response.status === 403) {
                setFeedback({ text: t.forbidden, error: true });
                return;
            }
            if (response.status === 409 && (await response.json()).error === 'quality_monitor_account_unavailable') {
                setFeedback({ text: t.accountUnavailable, error: true });
                void mutate();
                return;
            }
            if (!response.ok) throw new Error('saveFailed');
            setFeedback({ text: t.saved });
            setEditingId(null);
            setDraft(EMPTY);
            void mutate();
        } catch {
            setFeedback({ text: t.saveFailed, error: true });
        } finally {
            setBusy(null);
        }
    }

    async function run(configId: string) {
        if (busy) return;
        setBusy(configId);
        setRunFeedback(undefined);
        try {
            const response = await updateDashboard('POST', { configId });
            if (response.status === 401 || response.status === 403) {
                setRunFeedback({ configId, text: t.forbidden, error: true });
                return;
            }
            if (response.status === 409) {
                const { error: code } = await response.json();
                if (code === 'quality_manual_in_progress' || code === 'quality_monitor_account_unavailable') {
                    setRunFeedback(
                        code === 'quality_manual_in_progress'
                            ? { configId, text: t.inProgress }
                            : { configId, text: t.accountUnavailable, error: true },
                    );
                    void mutate();
                    return;
                }
            }
            if (!response.ok) throw new Error('runFailed');
            setRunFeedback({ configId, text: t.accepted });
            void mutate();
        } catch {
            setRunFeedback({ configId, text: t.runFailed, error: true });
        } finally {
            setBusy(null);
        }
    }

    return (
        <main
            className={`mx-auto w-full max-w-6xl space-y-5 px-4 py-6 sm:px-6 ${dark ? 'text-slate-100' : 'text-navy'}`}
        >
            <header className="flex flex-wrap items-start justify-between gap-4">
                <div>
                    <h1 className="text-2xl font-bold">{m.title}</h1>
                    <p className={`mt-2 text-sm ${muted}`}>{t.intro}</p>
                </div>
                {data?.publicVisible ? (
                    <Link
                        href="/models/quality"
                        className={`inline-flex min-h-11 items-center gap-2 rounded-lg border px-3 text-sm font-semibold focus-visible:outline-2 ${inputStyle}`}
                    >
                        {t.customerView} <ArrowUpRight size={16} aria-hidden="true" />
                    </Link>
                ) : null}
            </header>
            {error ? (
                <FormError severity="banner">{error.message === 'forbidden' ? t.forbidden : t.loadFailed}</FormError>
            ) : null}
            {!data && !error ? <p role="status">{m.loading}</p> : null}
            {data && monitoring ? (
                <>
                    <section className={`rounded-xl border p-4 sm:p-5 ${panel}`} aria-labelledby="quality-visibility">
                        <h2 id="quality-visibility" className="font-semibold">
                            {t.visibility}
                        </h2>
                        <label className="flex min-h-11 w-fit items-center gap-2 text-sm font-semibold">
                            <input
                                type="checkbox"
                                role="switch"
                                checked={data.publicVisible}
                                disabled={busy !== null}
                                className="size-4 accent-brand-accent"
                                onChange={(event) => saveVisibility(event.target.checked)}
                            />
                            {t.publicVisible}
                        </label>
                        {visibilityFeedback?.error ? <FormError>{visibilityFeedback.text}</FormError> : null}
                        <p role="status" className={`text-sm ${muted}`}>
                            {busy === 'visibility'
                                ? t.visibilitySaving
                                : !visibilityFeedback?.error && visibilityFeedback?.text}
                        </p>
                    </section>
                    <section className={`rounded-xl border p-4 sm:p-5 ${panel}`} aria-labelledby="quality-monitoring">
                        <div className="flex flex-wrap items-start justify-between gap-4">
                            <div className="space-y-1">
                                <h2 id="quality-monitoring" className="font-semibold">
                                    {t.monitoring}
                                </h2>
                                <p className={`text-sm ${muted}`}>{data.workerEnabled ? t.workerOn : t.workerOff}</p>
                                <p
                                    className={`text-sm ${data.monitorAccountReady ? muted : dark ? 'text-amber-200' : 'text-status-warning-text'}`}
                                >
                                    {data.monitorAccountReady ? t.accountReady : t.accountUnavailable}
                                </p>
                            </div>
                            <Button
                                variant="secondary"
                                className={outlineButton}
                                loading={isValidating}
                                disabled={busy !== null}
                                onClick={() => void mutate()}
                            >
                                {!isValidating ? <RefreshCw size={15} aria-hidden="true" /> : null}
                                {m.refresh}
                            </Button>
                        </div>
                        <form onSubmit={saveMonitoring} className="mt-4 space-y-3">
                            <label className="flex min-w-0 max-w-xl flex-col gap-1.5 text-sm font-medium">
                                {t.monitorAccount}
                                <select
                                    className={selectStyle}
                                    value={monitoringAccountId ?? ''}
                                    disabled={busy !== null}
                                    aria-describedby="quality-monitoring-hint"
                                    onChange={(event) => {
                                        setMonitoringDraft({
                                            ...monitoringDraft,
                                            accountId: event.target.value || null,
                                        });
                                        setMonitoringFeedback(undefined);
                                    }}
                                >
                                    <option value="">{t.chooseAccount}</option>
                                    {monitoringAccountId && !accountEligible ? (
                                        <option value={monitoringAccountId} disabled>
                                            {t.unavailableAccount}
                                        </option>
                                    ) : null}
                                    {monitoring.accounts.map((account) => (
                                        <option key={account.id} value={account.id}>
                                            {account.label}
                                        </option>
                                    ))}
                                </select>
                            </label>
                            {monitoring.accounts.length === 0 ? (
                                <p className={`text-sm ${muted}`}>{t.noAccounts}</p>
                            ) : null}
                            <label className="flex min-h-11 w-fit items-center gap-2 text-sm font-semibold">
                                <input
                                    type="checkbox"
                                    checked={monitoringEnabled}
                                    disabled={busy !== null}
                                    aria-describedby="quality-monitoring-hint"
                                    onChange={(event) => {
                                        setMonitoringDraft({ ...monitoringDraft, enabled: event.target.checked });
                                        setMonitoringFeedback(undefined);
                                    }}
                                    className="size-4 accent-brand-accent"
                                />
                                {t.toggleMonitoring}
                            </label>
                            <div id="quality-monitoring-hint" className={`space-y-1 text-sm ${muted}`}>
                                <p>{t.monitoringHint}</p>
                                <p>{t.temporaryKey}</p>
                            </div>
                            {monitoringEnabled && !accountEligible ? (
                                <p className={`text-sm ${dark ? 'text-amber-200' : 'text-status-warning-text'}`}>
                                    {t.accountRequired}
                                </p>
                            ) : null}
                            {monitoringFeedback?.error ? (
                                <FormError severity="banner">{monitoringFeedback.text}</FormError>
                            ) : null}
                            {monitoringFeedback && !monitoringFeedback.error ? (
                                <p role="status" className={`text-sm ${muted}`}>
                                    {monitoringFeedback.text}
                                </p>
                            ) : null}
                            <Button
                                type="submit"
                                loading={busy === 'monitoring'}
                                disabled={
                                    !monitoringChanged || busy !== null || (monitoringEnabled && !accountEligible)
                                }
                            >
                                {t.saveMonitoring}
                            </Button>
                        </form>
                    </section>
                    <ProbeSettingsPanel locale={locale} panel={panel} accounts={data.monitoring.accounts} />
                    {feedback?.error ? <FormError severity="banner">{feedback.text}</FormError> : null}
                    {feedback && !feedback.error ? (
                        <p role="status" className={`rounded-lg border p-3 text-sm ${panel}`}>
                            {feedback.text}
                        </p>
                    ) : null}
                    <section className={`rounded-xl border p-4 sm:p-5 ${panel}`} aria-labelledby="quality-config">
                        <h2 id="quality-config" tabIndex={-1} className="font-semibold">
                            {editingId ? t.editHeading : t.createHeading}
                        </h2>
                        <form className="mt-4 space-y-4" onSubmit={save}>
                            <div className="grid gap-3 md:grid-cols-3">
                                <label className="flex min-w-0 flex-col gap-1.5 text-sm font-medium">
                                    {t.group}
                                    <BillingGroupSelect
                                        dark={dark}
                                        ariaLabel={t.group}
                                        className={selectStyle}
                                        value={draft.groupId}
                                        required
                                        disabled={Boolean(editingId) || busy !== null}
                                        onValueChange={(value) =>
                                            setDraft({
                                                ...draft,
                                                groupId: value,
                                                modelId: '',
                                            })
                                        }
                                        options={[
                                            { value: '', name: t.chooseGroup },
                                            ...(editing && !groups.has(editing.groupId)
                                                ? [
                                                      {
                                                          value: editing.groupId,
                                                          name: editing.newapiGroup ?? editing.groupLabel,
                                                          description: editing.groupLabel,
                                                      },
                                                  ]
                                                : []),
                                            ...Array.from(groups, ([id, group]) => ({
                                                value: id,
                                                name: group.newapiGroup ?? group.groupLabel,
                                                description: group.groupLabel,
                                            })),
                                        ]}
                                    />
                                </label>
                                <label className="flex min-w-0 flex-col gap-1.5 text-sm font-medium">
                                    {t.model}
                                    <select
                                        className={selectStyle}
                                        value={draft.modelId}
                                        required
                                        disabled={Boolean(editingId) || !draft.groupId || busy !== null}
                                        onChange={(event) => setDraft({ ...draft, modelId: event.target.value })}
                                    >
                                        <option value="">{t.chooseModel}</option>
                                        {editing && !selectedModel ? (
                                            <option value={editing.modelId}>{editing.modelLabel}</option>
                                        ) : null}
                                        {models.map((model) => (
                                            <option key={model.modelId} value={model.modelId}>
                                                {model.modelSlug} · {model.protocol}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <label className="flex flex-col gap-1.5 text-sm font-medium">
                                    {t.interval}
                                    <select
                                        className={selectStyle}
                                        value={draft.intervalMinutes}
                                        disabled={busy !== null}
                                        onChange={(event) =>
                                            setDraft({ ...draft, intervalMinutes: Number(event.target.value) })
                                        }
                                    >
                                        {QUALITY_INTERVAL_MINUTES.map((minutes) => (
                                            <option key={minutes} value={minutes}>
                                                {formatInterval(minutes, locale)}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            </div>
                            <label className="flex min-h-11 w-fit items-center gap-2 text-sm font-semibold">
                                <input
                                    type="checkbox"
                                    checked={draft.enabled}
                                    disabled={busy !== null}
                                    aria-describedby={data.workerEnabled ? undefined : 'quality-schedule-hint'}
                                    onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
                                    className="size-4 accent-brand-accent"
                                />
                                {t.schedule}
                            </label>
                            {!data.workerEnabled ? (
                                <p id="quality-schedule-hint" className={`text-sm ${muted}`}>
                                    {t.scheduleHint}
                                </p>
                            ) : null}
                            <div className="flex flex-wrap items-center gap-2">
                                <Button
                                    type="submit"
                                    loading={busy === 'save'}
                                    disabled={!draft.groupId || !draft.modelId || busy !== null}
                                >
                                    {t.save}
                                </Button>
                                {editingId ? (
                                    <Button
                                        variant="secondary"
                                        className={outlineButton}
                                        disabled={busy !== null}
                                        onClick={() => {
                                            setEditingId(null);
                                            setDraft(EMPTY);
                                        }}
                                    >
                                        {t.cancel}
                                    </Button>
                                ) : null}
                            </div>
                        </form>
                    </section>
                    <section className="space-y-3" aria-labelledby="quality-configurations">
                        <h2 id="quality-configurations" className="font-semibold">
                            {t.configured}
                        </h2>
                        {data.items.length === 0 ? (
                            <p className={`rounded-xl border p-4 text-sm ${panel} ${muted}`}>{t.empty}</p>
                        ) : null}
                        {data.items.map((item) => (
                            <article
                                key={item.id}
                                className={`flex flex-wrap items-start justify-between gap-3 rounded-xl border p-4 ${panel}`}
                            >
                                <div className="min-w-0 space-y-1">
                                    <h3 className="break-words font-semibold">{item.modelLabel}</h3>
                                    <BillingGroupLabel
                                        name={item.newapiGroup ?? item.groupLabel}
                                        description={item.groupLabel}
                                        className="text-sm"
                                    />
                                    <p className={`break-words text-sm ${muted}`}>
                                        {item.modelSlug} · {item.protocol} ·{' '}
                                        {item.enabled ? (canRun ? t.scheduled : t.waiting) : t.paused}
                                    </p>
                                    <p className={`text-sm ${muted}`}>
                                        {t.interval} · {formatInterval(item.intervalMinutes, locale)}
                                    </p>
                                    {item.latestRun ? (
                                        <p className={`text-sm ${muted}`}>
                                            {m.latest} ·{' '}
                                            <time dateTime={item.latestRun.scheduledAt}>
                                                {formatter.format(new Date(item.latestRun.scheduledAt))}
                                            </time>{' '}
                                            · {m.states[item.latestRun.state]}
                                        </p>
                                    ) : null}
                                    {!item.eligible ? (
                                        <p
                                            className={`text-sm ${dark ? 'text-amber-200' : 'text-status-warning-text'}`}
                                        >
                                            {t.ineligible}
                                        </p>
                                    ) : null}
                                </div>
                                <div className="flex flex-wrap gap-2">
                                    <Button
                                        variant="secondary"
                                        className={outlineButton}
                                        disabled={busy !== null}
                                        onClick={() => edit(item)}
                                    >
                                        {t.edit}
                                    </Button>
                                    <Button
                                        variant="secondary"
                                        className={outlineButton}
                                        disabled={busy !== null || !canRun || !item.eligible}
                                        loading={busy === item.id}
                                        onClick={() => void run(item.id)}
                                    >
                                        {busy !== item.id ? <Play size={14} aria-hidden="true" /> : null}
                                        {t.run}
                                    </Button>
                                </div>
                                <p
                                    role="status"
                                    className={
                                        runFeedback?.configId === item.id ? 'w-full break-words text-sm' : 'sr-only'
                                    }
                                >
                                    {runFeedback?.configId === item.id ? (
                                        <span className={runFeedback.error ? 'text-status-error-text' : muted}>
                                            {runFeedback.text}
                                        </span>
                                    ) : null}
                                </p>
                            </article>
                        ))}
                    </section>
                </>
            ) : null}
        </main>
    );
}
