import { useState } from 'react';
import type { Locale } from '@/lib/locale';

import type { ModelPublishPreview, ModelPublishSelection } from '@/lib/admin/model-publish';

const texts = {
    zh: {
        title: '同步模型到 new-api',
        hint: '核对每个渠道的映射后，勾选要同步的条目。',
        blocked: '当前模型或渠道配置有问题，请检查启用档次、登记渠道和上游映射后重新预览。',
        empty: '暂无需要核对的渠道映射。',
        cancel: '取消',
        confirm: '确认同步',
        applying: '同步中...',
        selected: (count: number) => `已选 ${count} 条`,
        columns: ['选择', '模型', '当前映射', '目标映射', '状态与原因'],
        noMapping: '无映射',
        select: (channelId: number, slug: string) => `选择渠道 #${channelId} 的 ${slug}`,
        statuses: { eligible: '可同步', unnecessary: '无需同步', blocked: '已阻止' },
        reasons: {
            new_model: '渠道已配置目标型号，可以添加此模型',
            same_mapping: '当前映射与目标一致',
            same_name: '模型已按同名路由',
            existing_channel_mapping: '模型已登记，沿用渠道转发映射',
            mapping_conflict: '当前映射与目标冲突',
            unverified_upstream: '无法确认渠道支持目标上游模型',
            would_replace_direct_route: '可能改写已有模型的转发',
            channel_group_mismatch: '渠道还属于此模型未配置的分组',
        },
    },
    en: {
        title: 'Sync models to new-api',
        hint: 'Review each channel’s mappings and select the entries to sync.',
        blocked: 'Check enabled tiers, registered channels, and upstream mappings, then open a new preview.',
        empty: 'No channel mappings to review.',
        cancel: 'Cancel',
        confirm: 'Confirm sync',
        applying: 'Syncing...',
        selected: (count: number) => `${count} selected`,
        columns: ['Select', 'Model', 'Current mapping', 'Target mapping', 'Status and reason'],
        noMapping: 'No mapping',
        select: (channelId: number, slug: string) => `Select ${slug} on channel #${channelId}`,
        statuses: { eligible: 'Can sync', unnecessary: 'No sync needed', blocked: 'Blocked' },
        reasons: {
            new_model: 'The target is configured on this channel',
            same_mapping: 'The current and target mappings match',
            same_name: 'The model already routes by the same name',
            existing_channel_mapping: 'The model already uses this channel mapping',
            mapping_conflict: 'The current mapping conflicts with the target',
            unverified_upstream: 'The upstream model could not be verified for this channel',
            would_replace_direct_route: 'This mapping may change an existing route',
            channel_group_mismatch: 'The channel serves groups outside this model’s configuration',
        },
    },
};

interface ModelPublishDialogProps {
    preview: ModelPublishPreview;
    locale: Locale;
    isDark: boolean;
    applying: boolean;
    error: string;
    onCancel: () => void;
    onConfirm: (selections: ModelPublishSelection[]) => void;
}

export default function ModelPublishDialog({
    preview,
    locale,
    isDark,
    applying,
    error,
    onCancel,
    onConfirm,
}: ModelPublishDialogProps) {
    const t = locale === 'en' ? texts.en : texts.zh;
    const [selections, setSelections] = useState<ModelPublishSelection[]>([]);
    const globallyBlocked = Boolean(preview.blocked?.length);
    const border = isDark ? 'border-slate-600' : 'border-slate-200';
    const muted = isDark ? 'text-slate-300' : 'text-slate-600';

    return (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-3 sm:p-4">
            <section
                role="dialog"
                aria-modal="true"
                aria-labelledby="model-publish-title"
                aria-describedby="model-publish-hint"
                className={`flex max-h-[90dvh] w-full max-w-5xl flex-col rounded-2xl p-4 shadow-2xl sm:p-6 ${isDark ? 'bg-slate-800 text-slate-100' : 'bg-white text-slate-900'}`}
            >
                <h2 id="model-publish-title" className="text-lg font-semibold">
                    {t.title}
                </h2>
                <p id="model-publish-hint" className={`mt-2 text-sm ${muted}`}>
                    {t.hint}
                </p>
                {error && (
                    <p role="alert" className={`mt-3 text-sm ${isDark ? 'text-red-300' : 'text-red-700'}`}>
                        {error}
                    </p>
                )}
                {globallyBlocked && (
                    <p role="alert" className={`mt-3 text-sm ${isDark ? 'text-amber-200' : 'text-amber-800'}`}>
                        {t.blocked}
                    </p>
                )}
                <div className="mt-4 min-h-0 space-y-4 overflow-y-auto">
                    {preview.channels.length === 0 && <p className={`text-sm ${muted}`}>{t.empty}</p>}
                    {preview.channels.map((channel) => (
                        <div key={channel.id} className={`overflow-x-auto rounded-xl border ${border}`}>
                            <table className="w-full min-w-[38rem] border-collapse text-left text-sm">
                                <caption className={`border-b px-3 py-2 text-left font-semibold ${border}`}>
                                    {[channel.name, `#${channel.id}`].filter(Boolean).join(' ')}
                                </caption>
                                <thead className={`${muted} ${isDark ? 'bg-slate-700/60' : 'bg-slate-50'}`}>
                                    <tr>
                                        {t.columns.map((label) => (
                                            <th key={label} scope="col" className="px-3 py-2 text-xs font-medium">
                                                {label}
                                            </th>
                                        ))}
                                    </tr>
                                </thead>
                                <tbody>
                                    {channel.changes.map((change) => {
                                        const matches = (selection: ModelPublishSelection) =>
                                            selection.channel_id === channel.id && selection.slug === change.slug;
                                        return (
                                            <tr key={change.slug} className={`border-t align-top ${border}`}>
                                                <td className="px-3 py-2">
                                                    <input
                                                        type="checkbox"
                                                        aria-label={t.select(channel.id, change.slug)}
                                                        className="h-4 w-4 accent-indigo-600 disabled:cursor-not-allowed"
                                                        checked={selections.some(matches)}
                                                        disabled={
                                                            globallyBlocked || applying || change.status !== 'eligible'
                                                        }
                                                        onChange={(event) => {
                                                            const { checked } = event.currentTarget;
                                                            setSelections((current) =>
                                                                checked
                                                                    ? [
                                                                          ...current,
                                                                          { channel_id: channel.id, slug: change.slug },
                                                                      ]
                                                                    : current.filter(
                                                                          (selection) => !matches(selection),
                                                                      ),
                                                            );
                                                        }}
                                                    />
                                                </td>
                                                <th
                                                    scope="row"
                                                    className="break-all px-3 py-2 font-mono text-xs font-normal"
                                                >
                                                    {change.slug}
                                                </th>
                                                <td className={`break-all px-3 py-2 font-mono text-xs ${muted}`}>
                                                    {change.from ?? t.noMapping}
                                                </td>
                                                <td className="break-all px-3 py-2 font-mono text-xs">{change.to}</td>
                                                <td className="px-3 py-2 text-xs">
                                                    <div className="font-medium">{t.statuses[change.status]}</div>
                                                    <div className={`mt-1 ${muted}`}>{t.reasons[change.reason]}</div>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    ))}
                </div>
                <div className="mt-5 flex flex-wrap items-center justify-end gap-3">
                    <span role="status" className={`mr-auto text-sm ${muted}`}>
                        {t.selected(selections.length)}
                    </span>
                    <button
                        type="button"
                        onClick={onCancel}
                        disabled={applying}
                        className={`rounded-lg border px-4 py-2 text-sm font-medium disabled:opacity-50 ${border}`}
                    >
                        {t.cancel}
                    </button>
                    <button
                        type="button"
                        onClick={() => onConfirm(selections)}
                        disabled={globallyBlocked || applying || selections.length === 0}
                        className="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-600 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                        {applying ? t.applying : t.confirm}
                    </button>
                </div>
            </section>
        </div>
    );
}
