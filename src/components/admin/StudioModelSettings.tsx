'use client';
import { useEffect, useRef, useState } from 'react';
import {
    fitsProfile,
    defaultProfile,
    imageRatios,
    imageSizes,
    qualities,
    resolutions,
    videoRatios,
    type StudioEntry,
    type StudioPolicy,
    type StudioProfile,
} from '@/lib/toonflow/capabilities';

const endpoint = '/api/admin/models/studio';
type Entry = StudioEntry & { priced: string[] };
export function useStudioSettings(models: unknown) {
    const [entries, setEntries] = useState<Entry[]>([]);
    const [failed, setFailed] = useState(false);
    const [current, setCurrent] = useState<Entry | null>(null);
    const [refresh, setRefresh] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        fetch(endpoint, { signal: controller.signal, cache: 'no-store' })
            .then(async (response) => {
                if (!response.ok) throw new Error();
                const data = await response.json();
                if (!Array.isArray(data.entries)) throw new Error();
                if (!controller.signal.aborted) {
                    setEntries(data.entries);
                    setFailed(false);
                }
            })
            .catch(() => {
                if (!controller.signal.aborted) setFailed(true);
            });
        return () => controller.abort();
    }, [models, refresh]);
    const bySku = new Map(entries.flatMap((entry) => entry.skus.map((sku) => [sku, entry] as const)));
    return { entries, bySku, failed, current, open: setCurrent, reload: () => setRefresh((value) => value + 1) };
}
type Settings = ReturnType<typeof useStudioSettings>;
export function StudioCell({ settings, slug, en }: { settings: Settings; slug: string; en: boolean }) {
    if (settings.failed)
        return (
            <button type="button" className="text-xs text-amber-600" onClick={settings.reload}>
                {en ? 'Retry' : '重新加载'}
            </button>
        );
    const item = settings.bySku.get(slug);
    if (!item) return <span className="opacity-50">—</span>;
    const active = item.profile && item.enabled && item.priced.length > 0;
    let status = en ? 'Pending' : '待配置';
    if (item.policy.mode === 'off') status = en ? 'Off' : '已关闭';
    else if (!item.enabled) status = en ? 'Unlisted' : '未上架';
    else if (active) status = item.policy.mode === 'auto' ? (en ? 'Auto' : '自动启用') : en ? 'Custom' : '已配置';
    else if (item.profile) status = en ? 'Check price' : '核对定价';
    return (
        <button
            type="button"
            onClick={() => settings.open(item)}
            className="group inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 py-2 text-xs hover:bg-emerald-500/10 focus-visible:outline-emerald-500"
            aria-label={`${en ? 'Studio settings' : '创作台配置'} ${slug}`}
        >
            <span
                className={`size-1.5 rounded-full ${active ? 'bg-emerald-500' : item.policy.mode === 'off' ? 'bg-slate-400' : 'bg-amber-500'}`}
            />
            {status}
            <span className="text-emerald-600 group-hover:underline">{en ? 'Edit' : '配置'}</span>
        </button>
    );
}
function Choices<T extends string>({
    title,
    options,
    selected,
    onChange,
}: {
    title: string;
    options: readonly T[];
    selected: T[];
    onChange: (values: T[]) => void;
}) {
    return (
        <fieldset>
            <legend className="mb-2 font-medium">{title}</legend>
            <div className="flex flex-wrap gap-2">
                {options.map((value) => {
                    const checked = selected.includes(value);
                    return (
                        <label
                            key={value}
                            className={`inline-flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 ${checked ? 'border-emerald-500/60 bg-emerald-500/10' : 'border-slate-400/35'}`}
                        >
                            <input
                                type="checkbox"
                                checked={checked}
                                className="accent-emerald-600"
                                onChange={() =>
                                    onChange(checked ? selected.filter((x) => x !== value) : [...selected, value])
                                }
                            />
                            {value}
                        </label>
                    );
                })}
            </div>
        </fieldset>
    );
}
export function StudioDialog({
    entry,
    settings,
    dark,
    en,
}: {
    entry: Entry;
    settings: Settings;
    dark: boolean;
    en: boolean;
}) {
    const dialog = useRef<HTMLDialogElement>(null);
    const [mode, setMode] = useState(entry.policy.mode);
    const [draft, setDraft] = useState<StudioProfile>(
        () =>
            entry.profile ??
            (entry.policy.mode === 'off' ? entry.policy.profile : undefined) ??
            entry.automatic ??
            defaultProfile(entry.suggested ?? 'video'),
    );
    const [prefix, setPrefix] = useState(entry.policy.mode !== 'auto' ? (entry.policy.prefix ?? '') : '');
    const [feedback, setFeedback] = useState('');
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const close = () => settings.open(null);
    useEffect(() => {
        const el = dialog.current;
        el?.showModal();
        return () => el?.close();
    }, []);
    const text = (zh: string, english: string) => (en ? english : zh);
    const item = mode === 'auto' ? entry.automatic : draft;
    const limit = entry.inherited ? null : entry.automatic;
    const input = `min-h-10 w-full rounded-lg border border-slate-400/40 px-3 ${dark ? 'bg-slate-900' : 'bg-white'}`;
    const button = 'rounded-lg border border-slate-400/40 px-3 py-2 disabled:opacity-50';
    function reset() {
        setFeedback('');
        setError('');
    }
    async function submit(preview: boolean) {
        if (busy) return;
        reset();
        setBusy(true);
        const policy: StudioPolicy =
            mode === 'custom'
                ? { mode, profile: draft, ...(prefix.trim() ? { prefix: prefix.trim() } : {}) }
                : { mode };
        try {
            const response = await fetch(endpoint, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ slug: entry.slug, revision: entry.revision, policy, preview }),
            });
            const data = await response.json();
            if (!response.ok) {
                if (response.status === 409) settings.reload();
                throw new Error(data.error || text('请重新加载配置', 'Reload settings'));
            }
            if (!preview) {
                settings.reload();
                close();
                return;
            }
            setFeedback(
                mode === 'off'
                    ? text('保存后将停止接受该型号的新任务。', 'New jobs will be disabled.')
                    : data.priced.length
                      ? `${text('已有生效价格', 'Priced options')} · ${data.priced.join(' / ')}`
                      : text('暂未匹配可用模板或定价。', 'No matching template or price.'),
            );
        } catch (err) {
            setError(err instanceof Error ? err.message : text('操作失败', 'Request failed'));
        } finally {
            setBusy(false);
        }
    }
    const copies = settings.entries.filter(
        (source) =>
            source.slug !== entry.slug && source.profile?.kind === draft.kind && fitsProfile(source.profile, limit),
    );
    return (
        <dialog
            ref={dialog}
            aria-labelledby="studio-title"
            onCancel={(event) => {
                event.preventDefault();
                if (!busy) close();
            }}
            className={`m-auto w-[min(94vw,38rem)] rounded-2xl p-0 shadow-2xl backdrop:bg-slate-950/50 ${dark ? 'bg-slate-900 text-slate-100' : 'bg-white text-slate-900'}`}
        >
            <form
                className="flex max-h-[88dvh] flex-col text-sm"
                onChange={reset}
                onSubmit={(e) => {
                    e.preventDefault();
                    void submit(false);
                }}
            >
                <header className="border-b border-slate-400/25 p-5">
                    <div className="flex justify-between">
                        <h2 id="studio-title" className="text-lg font-semibold">
                            {text('创作台配置', 'Studio settings')}
                        </h2>
                        <button
                            type="button"
                            aria-label={text('关闭', 'Close')}
                            disabled={busy}
                            onClick={close}
                            className="px-2 text-xl"
                        >
                            ×
                        </button>
                    </div>
                    <p className="mt-1 break-all font-mono">{entry.slug}</p>
                    <p className="mt-1 text-xs opacity-75">
                        {entry.groups.join(' / ')} · {entry.skus.length} {text('个规格共用此配置', 'linked SKUs')} ·{' '}
                        {text('售价跟随账号定价', 'Account pricing')}
                    </p>
                </header>
                <fieldset disabled={busy} className="min-h-0 space-y-5 overflow-y-auto p-5">
                    <div className="flex rounded-lg bg-slate-400/15 p-1">
                        {(['auto', 'custom', 'off'] as const).map((value, index) => (
                            <label
                                key={value}
                                className={`flex-1 cursor-pointer rounded-md py-2 text-center has-[:focus-visible]:ring-2 ${mode === value ? 'bg-emerald-700 text-white' : ''}`}
                            >
                                <input
                                    type="radio"
                                    className="sr-only"
                                    checked={mode === value}
                                    name="studio-mode"
                                    onChange={() => setMode(value)}
                                />
                                {[text('自动匹配', 'Auto'), text('自定义', 'Customize'), text('关闭', 'Off')][index]}
                            </label>
                        ))}
                    </div>
                    {mode === 'auto' && (
                        <p>
                            {entry.inherited
                                ? `${text('继承自', 'Inherited from')} ${entry.inherited}`
                                : entry.automatic
                                  ? text('已匹配内置模板。下方显示该型号支持的参数。', 'Matched a built-in template.')
                                  : text(
                                        '暂无匹配模板。请切换到自定义并选择兼容协议。',
                                        'Choose Customize to set a compatible protocol.',
                                    )}
                        </p>
                    )}
                    {mode === 'off' && (
                        <p>
                            {text(
                                '保存后，所有工作区将停止接受该型号的新任务。已提交的任务仍可查询。',
                                'Disables new Studio jobs for this model. Existing jobs remain accessible.',
                            )}
                        </p>
                    )}
                    {mode === 'custom' && copies.length > 0 && (
                        <label className="block space-y-1">
                            <span>{text('复制同类模型参数', 'Copy settings')}</span>
                            <select
                                className={input}
                                value=""
                                onChange={(e) => {
                                    const source = copies.find((x) => x.slug === e.target.value);
                                    if (source?.profile) setDraft(source.profile);
                                }}
                            >
                                <option value="">{text('选择型号', 'Choose a model')}</option>
                                {copies.map((x) => (
                                    <option key={x.slug}>{x.slug}</option>
                                ))}
                            </select>
                        </label>
                    )}
                    {mode !== 'off' && item && (
                        <fieldset disabled={mode === 'auto'} className="space-y-4">
                            {item.kind === 'video' ? (
                                <>
                                    <label className="block space-y-1">
                                        <span>{text('视频协议', 'Video protocol')}</span>
                                        <select
                                            className={input}
                                            value={item.protocol}
                                            disabled={!!limit}
                                            onChange={(e) =>
                                                setDraft({ ...item, protocol: e.target.value as typeof item.protocol })
                                            }
                                        >
                                            <option value="seconds">
                                                {text('视频生成 · 按秒', 'Video · per second')}
                                            </option>
                                            <option value="seedance">
                                                Seedance · {text('视频 Token', 'video tokens')}
                                            </option>
                                        </select>
                                    </label>
                                    <Choices
                                        title={text('分辨率', 'Resolution')}
                                        options={limit?.kind === 'video' ? limit.resolutions : resolutions}
                                        selected={item.resolutions}
                                        onChange={(values) => setDraft({ ...item, resolutions: values })}
                                    />
                                    <Choices
                                        title={text('画面比例', 'Aspect ratio')}
                                        options={limit?.kind === 'video' ? limit.ratios : videoRatios}
                                        selected={item.ratios}
                                        onChange={(values) => setDraft({ ...item, ratios: values })}
                                    />
                                    <div className="grid grid-cols-2 gap-3">
                                        {(['min', 'max'] as const).map((field) => (
                                            <label className="space-y-1" key={field}>
                                                <span>
                                                    {field === 'min'
                                                        ? text('最短时长（秒）', 'Min seconds')
                                                        : text('最长时长（秒）', 'Max seconds')}
                                                </span>
                                                <input
                                                    type="number"
                                                    className={input}
                                                    required
                                                    min={limit?.kind === 'video' ? limit.min : 1}
                                                    max={limit?.kind === 'video' ? limit.max : 120}
                                                    value={item[field] || ''}
                                                    onChange={(e) =>
                                                        setDraft({ ...item, [field]: Number(e.target.value) })
                                                    }
                                                />
                                            </label>
                                        ))}
                                    </div>
                                </>
                            ) : item.kind === 'image' ? (
                                <>
                                    <p>OpenAI Images · {text('单张生成', 'Single image')}</p>
                                    <Choices
                                        title={text('尺寸', 'Size')}
                                        options={limit?.kind === 'image' ? limit.sizes : imageSizes}
                                        selected={item.sizes}
                                        onChange={(values) => setDraft({ ...item, sizes: values })}
                                    />
                                    <Choices
                                        title={text('画面比例', 'Aspect ratio')}
                                        options={limit?.kind === 'image' ? limit.ratios : imageRatios}
                                        selected={item.ratios}
                                        onChange={(values) => setDraft({ ...item, ratios: values })}
                                    />
                                    <Choices
                                        title={text('画质', 'Quality')}
                                        options={limit?.kind === 'image' ? limit.qualities : qualities}
                                        selected={item.qualities}
                                        onChange={(values) => setDraft({ ...item, qualities: values })}
                                    />
                                </>
                            ) : (
                                <p>
                                    {text(
                                        '音频生成 · 按次计费。通过提示词描述声音、语速和风格。代理计费目前支持 seed-audio-1.5。',
                                        'Audio generation · per request. Describe voice, speed and style in the prompt.',
                                    )}
                                </p>
                            )}
                            <label className="flex items-center gap-2">
                                <input
                                    type="checkbox"
                                    className="accent-emerald-600"
                                    checked={item.reference}
                                    onChange={(e) => setDraft({ ...item, reference: e.target.checked })}
                                />
                                {item.kind === 'audio'
                                    ? text('允许参考音频链接', 'Reference audio URL')
                                    : text('允许单张参考图', 'Single reference image')}
                            </label>
                        </fieldset>
                    )}
                    {mode === 'custom' && (
                        <label className="block space-y-1">
                            <span>
                                {text(
                                    '同组兼容型号自动继承的前缀（仅限相同协议及规格，可选）',
                                    'Optional prefix for compatible models in the same group',
                                )}
                            </span>
                            <input
                                className={input}
                                maxLength={100}
                                placeholder={text('例如 wan3.0-720p-，留空仅用于当前型号', 'e.g. wan3.0-720p-')}
                                value={prefix}
                                onChange={(e) => setPrefix(e.target.value)}
                            />
                        </label>
                    )}
                </fieldset>
                <footer className="border-t border-slate-400/25 p-4">
                    {error && (
                        <p role="alert" className="mb-3 text-red-500">
                            {error}
                        </p>
                    )}
                    {feedback && (
                        <p role="status" className="mb-3 text-emerald-600">
                            {feedback}
                        </p>
                    )}
                    <div className="flex flex-wrap justify-end gap-2">
                        <button type="button" disabled={busy} className={button} onClick={close}>
                            {text('取消', 'Cancel')}
                        </button>
                        <button type="button" className={button} disabled={busy} onClick={() => void submit(true)}>
                            {text('检查配置', 'Check')}
                        </button>
                        <button
                            type="submit"
                            disabled={busy}
                            className="rounded-lg bg-emerald-700 px-4 py-2 font-medium text-white disabled:opacity-50"
                        >
                            {text('保存配置', 'Save')}
                        </button>
                    </div>
                </footer>
            </form>
        </dialog>
    );
}
