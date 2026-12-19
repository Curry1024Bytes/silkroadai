import { useState } from 'react';
import type { Locale } from '@/lib/locale';

export interface GlobalModelRetirementPreview {
    preview_token: string;
    model: { id: string; slug: string; display_name: string };
    target_names: string[];
    channels: Array<{
        id: number;
        name: string;
        status: number | null;
        removed_models: string[];
        removed_mapping_keys: string[];
    }>;
    blockers: Array<{
        channel_id: number;
        channel_name: string;
        model_slug: string;
        model_name: string;
        shared_identifiers: string[];
    }>;
    price_history: 'preserved';
}

const texts = {
    zh: {
        title: '全局下架模型',
        intro: '此操作会停用并归档 Portal 模型，并从列出的 new-api 渠道移除模型名称与转发映射。价格、成本和历史记录会保留；不会删除共享计价配置。',
        model: '模型',
        names: '将移除的模型名称',
        affected: (count: number) => `受影响的 new-api 渠道：${count}`,
        noChannels: '未发现匹配的 new-api 渠道；确认后仍会停用并归档 Portal 模型。',
        channel: '渠道',
        models: 'models 中移除',
        mappings: 'model_mapping 中移除的键',
        none: '无',
        blockedTitle: '发现其他 Portal 模型共用路由，已阻止操作',
        blocker: (model: string, channel: number, identifiers: string) =>
            `模型「${model}」在渠道 #${channel} 共用：${identifiers}`,
        typeHint: (slug: string) => `为确认操作，请输入模型 Slug：${slug}`,
        inputLabel: '输入模型 Slug 确认',
        cancel: '取消',
        refresh: '重新预览',
        confirm: '确认全局下架',
        applying: '正在下架…',
        errorTitle: '下架未完成',
        staleHint: '状态可能已变化。请重新预览并核对后再操作。',
    },
    en: {
        title: 'Retire model globally',
        intro: 'This disables and archives the Portal model and removes the listed names and routing mappings from the affected new-api channels. Pricing, cost, and history are preserved; shared billing configuration is not deleted.',
        model: 'Model',
        names: 'Model names to remove',
        affected: (count: number) => `Affected new-api channels: ${count}`,
        noChannels:
            'No matching new-api channels were found. Confirming will still disable and archive the Portal model.',
        channel: 'Channel',
        models: 'Remove from models',
        mappings: 'Remove model_mapping keys',
        none: 'None',
        blockedTitle: 'Another Portal model shares a route; this operation is blocked',
        blocker: (model: string, channel: number, identifiers: string) =>
            `Model “${model}” shares on channel #${channel}: ${identifiers}`,
        typeHint: (slug: string) => `Type the model slug to confirm: ${slug}`,
        inputLabel: 'Type model slug to confirm',
        cancel: 'Cancel',
        refresh: 'Refresh preview',
        confirm: 'Retire globally',
        applying: 'Retiring…',
        errorTitle: 'Retirement did not complete',
        staleHint: 'State may have changed. Refresh the preview and review it before trying again.',
    },
};

interface Props {
    preview: GlobalModelRetirementPreview;
    locale: Locale;
    isDark: boolean;
    applying: boolean;
    refreshing: boolean;
    error: string;
    onCancel: () => void;
    onRefresh: () => void;
    onConfirm: (previewToken: string) => void;
}

export default function GlobalModelRetirementDialog({
    preview,
    locale,
    isDark,
    applying,
    refreshing,
    error,
    onCancel,
    onRefresh,
    onConfirm,
}: Props) {
    const t = locale === 'en' ? texts.en : texts.zh;
    const [confirmation, setConfirmation] = useState('');
    const border = isDark ? 'border-slate-600' : 'border-slate-200';
    const muted = isDark ? 'text-slate-300' : 'text-slate-600';
    const blocked = preview.blockers.length > 0;
    const confirmed = confirmation.trim() === preview.model.slug;

    return (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-3 sm:p-4">
            <section
                role="dialog"
                aria-modal="true"
                aria-labelledby="global-retirement-title"
                className={`flex max-h-[92dvh] w-full max-w-3xl flex-col rounded-2xl p-4 shadow-2xl sm:p-6 ${isDark ? 'bg-slate-800 text-slate-100' : 'bg-white text-slate-900'}`}
            >
                <h2 id="global-retirement-title" className="text-lg font-semibold">
                    {t.title}
                </h2>
                <p className={`mt-2 text-sm leading-6 ${muted}`}>{t.intro}</p>

                <div className="mt-4 min-h-0 space-y-4 overflow-y-auto pr-1">
                    <div className={`rounded-xl border p-3 ${border}`}>
                        <div className="text-sm font-semibold">{t.model}</div>
                        <div className="mt-1">{preview.model.display_name}</div>
                        <code className={`text-xs ${muted}`}>{preview.model.slug}</code>
                        <div className="mt-3 text-xs font-medium">{t.names}</div>
                        <div className="mt-1 flex flex-wrap gap-1.5">
                            {preview.target_names.map((name) => (
                                <code
                                    key={name}
                                    className={`rounded px-1.5 py-0.5 text-xs ${isDark ? 'bg-slate-700 text-slate-200' : 'bg-slate-100 text-slate-700'}`}
                                >
                                    {name}
                                </code>
                            ))}
                        </div>
                    </div>

                    <div>
                        <h3 className="text-sm font-semibold">{t.affected(preview.channels.length)}</h3>
                        {preview.channels.length === 0 ? (
                            <p
                                className={`mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm ${isDark ? 'text-amber-200' : 'text-amber-800'}`}
                            >
                                {t.noChannels}
                            </p>
                        ) : (
                            <div className="mt-2 space-y-2">
                                {preview.channels.map((channel) => (
                                    <div key={channel.id} className={`rounded-xl border p-3 ${border}`}>
                                        <div className="text-sm font-medium">
                                            {t.channel}: {channel.name} (#{channel.id})
                                        </div>
                                        <div className={`mt-2 grid gap-2 text-xs sm:grid-cols-2 ${muted}`}>
                                            <div>
                                                <span className="font-medium">{t.models}: </span>
                                                <code className="break-all">
                                                    {channel.removed_models.join(', ') || t.none}
                                                </code>
                                            </div>
                                            <div>
                                                <span className="font-medium">{t.mappings}: </span>
                                                <code className="break-all">
                                                    {channel.removed_mapping_keys.join(', ') || t.none}
                                                </code>
                                            </div>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>

                    {blocked && (
                        <div
                            role="alert"
                            className={`rounded-lg border p-3 text-sm ${isDark ? 'border-red-800 bg-red-950/40 text-red-200' : 'border-red-200 bg-red-50 text-red-800'}`}
                        >
                            <div className="font-semibold">{t.blockedTitle}</div>
                            <ul className="mt-2 list-disc space-y-1 pl-5">
                                {preview.blockers.map((item) => (
                                    <li key={`${item.channel_id}:${item.model_slug}`}>
                                        {t.blocker(
                                            item.model_slug,
                                            item.channel_id,
                                            item.shared_identifiers.join(', '),
                                        )}
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}

                    {error && (
                        <div
                            role="alert"
                            className={`rounded-lg border p-3 text-sm ${isDark ? 'border-red-800 bg-red-950/40 text-red-200' : 'border-red-200 bg-red-50 text-red-800'}`}
                        >
                            <div className="font-semibold">{t.errorTitle}</div>
                            <p className="mt-1">{error}</p>
                            <p className="mt-1 text-xs opacity-80">{t.staleHint}</p>
                        </div>
                    )}

                    {!blocked && (
                        <div>
                            <label htmlFor="global-retirement-confirm" className="mb-1 block text-sm font-medium">
                                {t.inputLabel}
                            </label>
                            <p className={`mb-2 text-xs ${muted}`}>{t.typeHint(preview.model.slug)}</p>
                            <input
                                id="global-retirement-confirm"
                                autoComplete="off"
                                spellCheck={false}
                                value={confirmation}
                                onChange={(event) => setConfirmation(event.target.value)}
                                className={`w-full rounded-lg border px-3 py-2 font-mono text-sm focus:outline-none focus:ring-2 focus:ring-red-500/40 ${isDark ? 'border-slate-600 bg-slate-900 text-slate-100' : 'border-slate-300 bg-white text-slate-900'}`}
                            />
                        </div>
                    )}
                </div>

                <div className="mt-5 flex flex-wrap justify-end gap-2">
                    <button
                        type="button"
                        onClick={onCancel}
                        disabled={applying || refreshing}
                        className={`rounded-lg border px-4 py-2 text-sm font-medium disabled:opacity-50 ${border}`}
                    >
                        {t.cancel}
                    </button>
                    {error && (
                        <button
                            type="button"
                            onClick={onRefresh}
                            disabled={applying || refreshing}
                            className={`rounded-lg border px-4 py-2 text-sm font-medium disabled:opacity-50 ${border}`}
                        >
                            {t.refresh}
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={() => onConfirm(preview.preview_token)}
                        disabled={blocked || !confirmed || applying || refreshing || Boolean(error)}
                        className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                        {applying ? t.applying : t.confirm}
                    </button>
                </div>
            </section>
        </div>
    );
}
