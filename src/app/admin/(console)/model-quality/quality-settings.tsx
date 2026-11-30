'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { ArrowUpRight, Play, RefreshCw } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { FormError } from '@/components/ui/FormError';
import { intlLocale, pickMessages, type Locale } from '@/lib/i18n';
import { qualityMessages } from '@/app/models/quality/messages';

type Target = {
    groupId: string;
    groupLabel: string;
    modelId: string;
    modelSlug: string;
    modelLabel: string;
    protocol: string;
};
type Item = Target & {
    id: string;
    tokenId: string;
    enabled: boolean;
    dailyBudgetCny: string;
    reservePerCheckCny: string;
    eligible: boolean;
    latestRun?: { state: keyof (typeof qualityMessages)['zh']['states']; scheduledAt: string } | null;
};
type ProbeToken = { id: string; label: string; groupId: string; modelSlugs: string[] };
type DashboardData = { workerEnabled: boolean; items: Item[]; targets: Target[]; tokens: ProbeToken[] };
type Draft = {
    groupId: string;
    modelId: string;
    tokenId: string;
    enabled: boolean;
    dailyBudgetCny: string;
    reservePerCheckCny: string;
};

const ENDPOINT = '/api/admin/model-quality';
const EMPTY: Draft = {
    groupId: '',
    modelId: '',
    tokenId: '',
    enabled: false,
    dailyBudgetCny: '',
    reservePerCheckCny: '',
};
const COPY = {
    zh: {
        intro: '按客户分组与模型配置抽样。每小时的 00 分和 30 分为计划检测窗口。',
        workerOn: '检测执行已启用',
        workerOff: '检测执行已关闭',
        workerUser: '通过 MODEL_QUALITY_ENABLED 启用执行。MODEL_QUALITY_MONITOR_USER_ID 指定专用检测账号。',
        customerView: '查看客户看板',
        editHeading: '编辑检测配置',
        createHeading: '添加检测配置',
        configured: '已配置的检测',
        group: '分组',
        chooseGroup: '选择分组',
        model: '模型',
        chooseModel: '选择模型',
        token: '检测 API Key',
        chooseToken: '选择该分组的专用 API Key',
        noToken: '该分组和模型没有可用的专用 API Key。',
        budget: '每日预算（元）',
        reserve: '每项检测预留（元）',
        budgetHelp: '预算按分组和模型独立计算。每项检测提交前预留额度。',
        schedule: '启用每半小时检测',
        scheduled: '定时检测已开启',
        paused: '定时检测已暂停',
        save: '保存配置',
        cancel: '取消编辑',
        saved: '检测配置已保存。',
        saveFailed: '无法保存检测配置。请检查分组、模型、Key 和预算。',
        loadFailed: '暂时无法读取检测配置。',
        forbidden: '此操作需要超级管理员权限。',
        badBudget: '请填写大于零且不超过 100,000 元的金额，最多六位小数。每日预算至少覆盖两项检测。',
        empty: '暂无检测配置。',
        edit: '编辑',
        run: '检测一轮',
        queued: '已加入本半小时的检测队列。',
        duplicate: '本半小时已有检测记录。',
        runFailed: '未能加入检测队列。请检查执行开关、检测配置和可用预算。',
        ineligible: '当前配置不可用，请核对分组、模型和 Key。',
    },
    en: {
        intro: 'Configure samples by customer group and model. Scheduled rounds start on the hour and half-hour.',
        workerOn: 'Quality check execution is enabled',
        workerOff: 'Quality check execution is disabled',
        workerUser:
            'Use MODEL_QUALITY_ENABLED to enable execution and MODEL_QUALITY_MONITOR_USER_ID to select a dedicated account.',
        customerView: 'Open customer dashboard',
        editHeading: 'Edit check configuration',
        createHeading: 'Add check configuration',
        configured: 'Configured checks',
        group: 'Group',
        chooseGroup: 'Select a group',
        model: 'Model',
        chooseModel: 'Select a model',
        token: 'Probe API key',
        chooseToken: 'Select a dedicated API key in this group',
        noToken: 'There is no eligible dedicated API key for this group and model.',
        budget: 'Daily budget (CNY)',
        reserve: 'Reserve per check (CNY)',
        budgetHelp: 'Each group and model has its own budget. A check reserves funds before it is dispatched.',
        schedule: 'Run every 30 minutes',
        scheduled: 'Schedule enabled',
        paused: 'Schedule paused',
        save: 'Save configuration',
        cancel: 'Cancel editing',
        saved: 'Configuration saved.',
        saveFailed: 'Unable to save the configuration. Check the group, model, key, and budget.',
        loadFailed: 'Unable to load check configurations.',
        forbidden: 'This action requires superadmin access.',
        badBudget:
            'Enter positive amounts up to CNY 100,000 and six decimal places. The daily budget must cover two checks.',
        empty: 'No check configurations yet.',
        edit: 'Edit',
        run: 'Queue a round',
        queued: 'A round was queued for this 30-minute slot.',
        duplicate: 'This 30-minute slot already has a round.',
        runFailed: 'Unable to queue a round. Check execution, configuration, and available budget.',
        ineligible: 'This configuration is unavailable. Check the group, model, and key.',
    },
};

async function readDashboard(url: string): Promise<DashboardData> {
    const response = await fetch(url, { cache: 'no-store' });
    if (response.status === 401 || response.status === 403) throw new Error('forbidden');
    if (!response.ok) throw new Error('loadFailed');
    return response.json();
}

async function updateDashboard(method: 'PUT' | 'POST', payload: object) {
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
    const [busy, setBusy] = useState<string | null>(null);
    const groups = new Map(data?.targets.map((target) => [target.groupId, target.groupLabel]));
    const models = data?.targets.filter((target) => target.groupId === draft.groupId) ?? [];
    const selectedModel = models.find((model) => model.modelId === draft.modelId);
    const tokens =
        data?.tokens.filter(
            (token) =>
                token.groupId === draft.groupId && selectedModel && token.modelSlugs.includes(selectedModel.modelSlug),
        ) ?? [];
    const editing = data?.items.find((item) => item.id === editingId);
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
        const { groupId, modelId, tokenId, enabled, dailyBudgetCny, reservePerCheckCny } = item;
        setDraft({ groupId, modelId, tokenId, enabled, dailyBudgetCny, reservePerCheckCny });
        document.getElementById('quality-config')?.focus();
    }

    async function save(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy) return;
        const dailyBudgetCny = Number(draft.dailyBudgetCny);
        const reservePerCheckCny = Number(draft.reservePerCheckCny);
        const validAmount = (value: number) =>
            value >= 0.000001 && value <= 100_000 && Number(value.toFixed(6)) === value;
        if (
            !validAmount(dailyBudgetCny) ||
            !validAmount(reservePerCheckCny) ||
            2 * reservePerCheckCny > dailyBudgetCny
        ) {
            setFeedback({ text: t.badBudget, error: true });
            return;
        }
        setBusy('save');
        setFeedback(undefined);
        try {
            const response = await updateDashboard('PUT', { ...draft, dailyBudgetCny, reservePerCheckCny });
            if (response.status === 401 || response.status === 403) {
                setFeedback({ text: t.forbidden, error: true });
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
        setFeedback(undefined);
        try {
            const response = await updateDashboard('POST', { configId });
            if (response.status === 401 || response.status === 403) {
                setFeedback({ text: t.forbidden, error: true });
                return;
            }
            if (response.status === 409 && (await response.json()).error === 'quality_already_queued') {
                setFeedback({ text: t.duplicate });
                void mutate();
                return;
            }
            if (!response.ok) throw new Error('runFailed');
            setFeedback({ text: t.queued });
            void mutate();
        } catch {
            setFeedback({ text: t.runFailed, error: true });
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
                <Link
                    href="/models/quality"
                    className={`inline-flex min-h-11 items-center gap-2 rounded-lg border px-3 text-sm font-semibold focus-visible:outline-2 ${inputStyle}`}
                >
                    {t.customerView} <ArrowUpRight size={16} aria-hidden="true" />
                </Link>
            </header>
            {error ? (
                <FormError severity="banner">{error.message === 'forbidden' ? t.forbidden : t.loadFailed}</FormError>
            ) : null}
            {!data && !error ? <p role="status">{m.loading}</p> : null}
            {data ? (
                <>
                    <section
                        className={`flex flex-wrap items-center justify-between gap-4 rounded-xl border p-4 ${panel}`}
                    >
                        <div>
                            <p className="font-semibold">{data.workerEnabled ? t.workerOn : t.workerOff}</p>
                            <p className={`mt-1 text-sm ${muted}`}>{t.workerUser}</p>
                        </div>
                        <Button
                            variant="secondary"
                            className={outlineButton}
                            loading={isValidating}
                            onClick={() => void mutate()}
                        >
                            {!isValidating ? <RefreshCw size={15} aria-hidden="true" /> : null}
                            {m.refresh}
                        </Button>
                    </section>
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
                                    <select
                                        className={selectStyle}
                                        value={draft.groupId}
                                        required
                                        disabled={Boolean(editingId) || busy !== null}
                                        onChange={(event) =>
                                            setDraft({
                                                ...draft,
                                                groupId: event.target.value,
                                                modelId: '',
                                                tokenId: '',
                                            })
                                        }
                                    >
                                        <option value="">{t.chooseGroup}</option>
                                        {editing && !groups.has(editing.groupId) ? (
                                            <option value={editing.groupId}>{editing.groupLabel}</option>
                                        ) : null}
                                        {Array.from(groups, ([id, label]) => (
                                            <option key={id} value={id}>
                                                {label}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <label className="flex min-w-0 flex-col gap-1.5 text-sm font-medium">
                                    {t.model}
                                    <select
                                        className={selectStyle}
                                        value={draft.modelId}
                                        required
                                        disabled={Boolean(editingId) || !draft.groupId || busy !== null}
                                        onChange={(event) =>
                                            setDraft({ ...draft, modelId: event.target.value, tokenId: '' })
                                        }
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
                                <label className="flex min-w-0 flex-col gap-1.5 text-sm font-medium">
                                    {t.token}
                                    <select
                                        className={selectStyle}
                                        value={draft.tokenId}
                                        required
                                        disabled={!draft.modelId || busy !== null}
                                        onChange={(event) => setDraft({ ...draft, tokenId: event.target.value })}
                                    >
                                        <option value="">{t.chooseToken}</option>
                                        {editing && !tokens.some(({ id }) => id === editing.tokenId) ? (
                                            <option value={editing.tokenId}>{t.ineligible}</option>
                                        ) : null}
                                        {tokens.map((token) => (
                                            <option key={token.id} value={token.id}>
                                                {token.label}
                                            </option>
                                        ))}
                                    </select>
                                    {draft.modelId && tokens.length === 0 ? (
                                        <span className={`font-normal ${muted}`}>{t.noToken}</span>
                                    ) : null}
                                </label>
                                <label className="flex flex-col gap-1.5 text-sm font-medium">
                                    {t.budget}
                                    <Input
                                        className={inputStyle}
                                        type="number"
                                        min="0.000001"
                                        max="100000"
                                        step="any"
                                        value={draft.dailyBudgetCny}
                                        required
                                        disabled={busy !== null}
                                        onChange={(event) => setDraft({ ...draft, dailyBudgetCny: event.target.value })}
                                    />
                                </label>
                                <label className="flex flex-col gap-1.5 text-sm font-medium">
                                    {t.reserve}
                                    <Input
                                        className={inputStyle}
                                        type="number"
                                        min="0.000001"
                                        max="100000"
                                        step="any"
                                        value={draft.reservePerCheckCny}
                                        required
                                        disabled={busy !== null}
                                        onChange={(event) =>
                                            setDraft({ ...draft, reservePerCheckCny: event.target.value })
                                        }
                                    />
                                </label>
                            </div>
                            <p className={`text-sm ${muted}`}>{t.budgetHelp}</p>
                            <label className="flex min-h-11 w-fit items-center gap-2 text-sm font-semibold">
                                <input
                                    type="checkbox"
                                    checked={draft.enabled}
                                    disabled={busy !== null}
                                    onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
                                    className="size-4 accent-brand-accent"
                                />
                                {t.schedule}
                            </label>
                            <div className="flex flex-wrap items-center gap-2">
                                <Button
                                    type="submit"
                                    loading={busy === 'save'}
                                    disabled={!draft.groupId || !draft.modelId || !draft.tokenId || busy !== null}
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
                                    <h3 className="break-words font-semibold">
                                        {item.groupLabel} · {item.modelLabel}
                                    </h3>
                                    <p className={`break-words text-sm ${muted}`}>
                                        {item.modelSlug} · {item.protocol} · {item.enabled ? t.scheduled : t.paused}
                                    </p>
                                    <p className={`text-sm ${muted}`}>
                                        {t.budget} ¥{item.dailyBudgetCny} · {t.reserve} ¥{item.reservePerCheckCny}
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
                                        disabled={busy !== null || !data.workerEnabled || !item.eligible}
                                        loading={busy === item.id}
                                        onClick={() => void run(item.id)}
                                    >
                                        {busy !== item.id ? <Play size={14} aria-hidden="true" /> : null}
                                        {t.run}
                                    </Button>
                                </div>
                            </article>
                        ))}
                    </section>
                </>
            ) : null}
        </main>
    );
}
