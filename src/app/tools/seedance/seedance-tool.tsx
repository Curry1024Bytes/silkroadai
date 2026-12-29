'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useMessages } from '@/lib/i18n/client';
import { toolsMessages } from '@/lib/i18n/messages/tools';
import { isSdSpecialPublicModel, sdSpecialZone, supportsSdSpecialReferenceAudio } from '@/lib/sd-special-video';

type Mode = 'text' | 'image' | 'multi' | 'frames' | 'audio';
type Source = 'overseas' | 'reverse' | 'cn' | 'official' | 'special' | 'normal';

const MODE_KEYS: Mode[] = ['text', 'image', 'multi', 'frames', 'audio'];
const RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];

function detectSource(id: string): Source {
    if (/^dreamina-/i.test(id)) return 'overseas';
    if (/^seedance-2\.0-(720|1080)$/i.test(id)) return 'reverse';
    if (/^seedance2\.[05]-/i.test(id)) return 'cn';
    if (/^doubao-seedance-(?:2-[05]|flash)-/i.test(id)) return 'official';
    if (isSdSpecialPublicModel(id)) return 'special';
    return 'normal';
}
function groupModels(models: string[]): { source: Source; ids: string[] }[] {
    const by: Record<Source, string[]> = { overseas: [], reverse: [], cn: [], official: [], special: [], normal: [] };
    for (const m of models) by[detectSource(m)].push(m);
    return (['official', 'special', 'overseas', 'reverse', 'cn', 'normal'] as Source[])
        .filter((s) => by[s].length)
        .map((s) => ({ source: s, ids: by[s] }));
}

function isOfficialFlash(model: string) {
    return model === 'doubao-seedance-flash-261101';
}

function officialResolutions(model: string): string[] {
    if (model === 'doubao-seedance-2-0-260128') return ['480p', '720p', '1080p', '4k'];
    if (model === 'doubao-seedance-2-5-260628') return ['480p', '720p', '1080p'];
    return ['480p', '720p'];
}

function resolutionOptions(model: string, specialResolutions: Record<string, string[]>): string[] {
    const source = detectSource(model);
    if (source === 'official') return officialResolutions(model);
    if (source === 'special') return specialResolutions[model] ?? ['480p', '720p'];
    return [];
}

function modelForMode(model: string, mode: Mode): string {
    const source = detectSource(model);
    if (source !== 'overseas' && source !== 'cn') return model;
    const base = model.replace(/-ref$/i, '');
    return mode === 'text' ? base : `${base}-ref`;
}

export function modesForModel(model: string, models: string[]): Mode[] {
    return MODE_KEYS.filter((mode) => {
        // SD 特惠上游 accepts at most one reference image per request. The
        // workbench's `multi` payload would emit two entries with the same
        // `type: "image"`, which studioVideoRequest rejects. Keep the UI in
        // sync with that request contract and expose only single-image mode.
        if (isSdSpecialPublicModel(model) && mode === 'multi') return false;
        if (isSdSpecialPublicModel(model) && mode === 'frames') return false;
        if (isSdSpecialPublicModel(model) && mode === 'audio' && !supportsSdSpecialReferenceAudio(model)) return false;
        return models.includes(modelForMode(model, mode));
    });
}

function defaultRatio(model: string, mode: Mode, ratio: string) {
    if (isOfficialFlash(model)) return '16:9';
    if (model === 'doubao-seedance-2-5-260628' && mode === 'frames') return 'adaptive';
    if (ratio === 'adaptive' && detectSource(model) !== 'official') return '16:9';
    if (ratio === '21:9' && isSdSpecialPublicModel(model) && sdSpecialZone(model) !== 'activity') return '16:9';
    return ratio;
}

// 按模型协议与玩法填写请求字段。
export function buildBody(
    model: string,
    mode: Mode,
    prompt: string,
    seconds: string,
    ratio: string,
    images: string[],
    audio: string,
    resolution = '720p',
): Record<string, unknown> {
    const src = detectSource(model);
    const duration = Number(seconds) || 5;
    if (src === 'official') {
        const content: Record<string, unknown>[] = [{ type: 'text', text: prompt }];
        if (mode !== 'text') {
            const count = mode === 'frames' ? 2 : mode === 'multi' ? 9 : 1;
            for (const [index, url] of images.slice(0, count).entries()) {
                if (!url) continue;
                const role = mode === 'frames' ? (index === 0 ? 'first_frame' : 'last_frame') : 'reference_image';
                content.push({ type: 'image_url', role, image_url: { url } });
            }
            if (mode === 'audio' && audio)
                content.push({ type: 'audio_url', role: 'reference_audio', audio_url: { url: audio } });
        }
        return {
            model,
            content,
            duration: isOfficialFlash(model) ? 4 : duration,
            ratio: defaultRatio(model, mode, ratio),
            resolution,
        };
    }
    if (src === 'special') {
        const references: Record<string, string>[] = [];
        if (mode !== 'text') {
            const count = mode === 'multi' ? 2 : 1;
            for (const url of images.slice(0, count)) {
                if (url) references.push({ type: 'image', role: 'reference', url });
            }
            if (mode === 'audio' && audio) references.push({ type: 'audio', role: 'reference', url: audio });
        }
        return {
            model,
            prompt,
            duration,
            aspect_ratio: ratio,
            resolution,
            ...(references.length ? { references } : {}),
        };
    }
    const b: Record<string, unknown> = { model: modelForMode(model, mode), prompt };
    if (src === 'normal' || src === 'cn') b.duration = duration;
    else b.seconds = String(seconds || '5');
    if (ratio) b.aspect_ratio = ratio;

    if (mode === 'image') {
        if (src === 'reverse') b.image_url = images[0];
        else b.image = images[0];
    } else if (mode === 'multi') {
        if (src === 'overseas' || src === 'cn') b.images = images;
        else if (src === 'reverse') b.reference_image_urls = images;
        else b.reference_images = images;
    } else if (mode === 'frames') {
        if (src === 'overseas' || src === 'cn') {
            b.first_frame = images[0];
            b.last_frame = images[1];
        } else if (src === 'reverse') {
            b.reference_image_urls = [images[0], images[1]];
            b.video_config = { reference_mode: 'start_end' };
        } else {
            b.image = images[0];
            b.last_frame_image = images[1];
        }
    } else if (mode === 'audio') {
        if (src === 'reverse') b.image_url = images[0];
        else b.image = images[0];
        b.audio_url = audio;
    }
    return b;
}

function hasFormMedia(model: string, mode: Mode, images: string[], audio: string): boolean {
    if (mode === 'text') return true;
    const valid = isSdSpecialPublicModel(model)
        ? (url: string | undefined) => /^https?:\/\/\S+$/i.test(url ?? '')
        : (url: string | undefined) => Boolean(url?.trim());
    if (!valid(images[0])) return false;
    if (mode === 'frames') return valid(images[1]);
    if (mode === 'multi') return images.every(valid);
    if (mode === 'audio') return valid(audio);
    return true;
}

function findStr(obj: unknown, key: string): string | null {
    let out: string | null = null;
    const walk = (n: unknown) => {
        if (out) return;
        if (Array.isArray(n)) n.forEach(walk);
        else if (n && typeof n === 'object') {
            const o = n as Record<string, unknown>;
            const v = o[key];
            if (typeof v === 'string' && v.startsWith('http')) out = v;
            else Object.values(o).forEach(walk);
        }
    };
    walk(obj);
    return out;
}
function findStatus(obj: unknown): string {
    const walk = (n: unknown): string => {
        if (Array.isArray(n)) {
            for (const x of n) {
                const r = walk(x);
                if (r) return r;
            }
        } else if (n && typeof n === 'object') {
            const o = n as Record<string, unknown>;
            if (typeof o.status === 'string') return o.status;
            for (const v of Object.values(o)) {
                const r = walk(v);
                if (r) return r;
            }
        }
        return '';
    };
    return walk(obj);
}

export function SeedanceTool() {
    const m = useMessages(toolsMessages);
    const t = m.seedance;
    const sourceLabel = (s: Source): string => t.sources[s];
    const [key, setKey] = useState('');
    const [showKey, setShowKey] = useState(false);
    const [models, setModels] = useState<string[]>([]);
    const [loadingModels, setLoadingModels] = useState(false);
    const [model, setModel] = useState('');
    const [mode, setMode] = useState<Mode>('text');
    const [prompt, setPrompt] = useState(t.defaultPrompt);
    const [seconds, setSeconds] = useState('5');
    const [ratio, setRatio] = useState('16:9');
    const [resolution, setResolution] = useState('720p');
    const [specialResolutions, setSpecialResolutions] = useState<Record<string, string[]>>({});
    const [images, setImages] = useState<string[]>([]);
    const [audio, setAudio] = useState('');
    const [uploading, setUploading] = useState(false);
    const [bodyJson, setBodyJson] = useState('');
    const [manualEdit, setManualEdit] = useState(false); // 用户手改过请求 JSON → 提交用文本框而非表单重建
    const [status, setStatus] = useState<'idle' | 'running' | 'done' | 'error'>('idle');
    const [progress, setProgress] = useState('');
    const [videoUrl, setVideoUrl] = useState('');
    const [raw, setRaw] = useState('');
    const [err, setErr] = useState('');

    const grouped = useMemo(() => groupModels(models), [models]);
    const src = model ? detectSource(model) : null;
    const modes = modesForModel(model, models);
    const availableResolutions = resolutionOptions(model, specialResolutions);
    const fixedRatio = isOfficialFlash(model) || (model === 'doubao-seedance-2-5-260628' && mode === 'frames');
    const availableRatios = fixedRatio
        ? [defaultRatio(model, mode, ratio)]
        : src === 'official'
          ? [...RATIOS, 'adaptive']
          : src === 'special' && sdSpecialZone(model) !== 'activity'
            ? RATIOS.filter((r) => r !== '21:9')
            : RATIOS;

    const selectModel = useCallback(
        (next: string, available: string[], options: Record<string, string[]>) => {
            const nextModes = modesForModel(next, available);
            const nextMode = nextModes.includes(mode) ? mode : (nextModes[0] ?? 'text');
            const resolutions = resolutionOptions(next, options);
            setModel(next);
            setMode(nextMode);
            setResolution(resolutions.includes('720p') ? '720p' : (resolutions[0] ?? '720p'));
            setRatio(defaultRatio(next, nextMode, ratio));
            setSeconds(isOfficialFlash(next) ? '4' : '5');
            if (detectSource(next) !== src || mode !== nextMode) {
                setImages([]);
                setAudio('');
            }
        },
        [mode, ratio, src],
    );

    // Authenticated downloads use a local object URL. Release the underlying
    // file when the next result arrives or the page is closed.
    useEffect(() => {
        return () => {
            if (videoUrl.startsWith('blob:')) URL.revokeObjectURL(videoUrl);
        };
    }, [videoUrl]);

    // 表单变化 → 自动重建请求 JSON + 退出"手改"模式(改任意表单项会覆盖手改内容)
    useEffect(() => {
        if (!model) return;
        setBodyJson(
            JSON.stringify(
                buildBody(
                    model,
                    mode,
                    prompt,
                    seconds,
                    ratio,
                    images.map((url) => url.trim()).filter(Boolean),
                    audio.trim(),
                    resolution,
                ),
                null,
                2,
            ),
        );
        setManualEdit(false);
    }, [model, mode, prompt, seconds, ratio, images, audio, resolution]);

    const loadModels = useCallback(async () => {
        setErr('');
        setLoadingModels(true);
        try {
            const r = await fetch('/api/tools/seedance/models', { headers: { Authorization: `Bearer ${key.trim()}` } });
            const j = await r.json();
            if (!r.ok) throw new Error(m.shared.apiError(j?.error?.message || j?.error || m.shared.loadFailed));
            const ms: string[] = j.models || [];
            if (!ms.length) throw new Error(t.noModels);
            const options: Record<string, string[]> = j.specialResolutions ?? {};
            setSpecialResolutions(options);
            setModels(ms);
            selectModel(ms[0], ms, options);
        } catch (e) {
            setErr(String(e instanceof Error ? e.message : e));
            setModels([]);
            setModel('');
            setSpecialResolutions({});
        } finally {
            setLoadingModels(false);
        }
    }, [key, m, t, selectModel]);

    const uploadReference = useCallback(
        async (file: File): Promise<string> => {
            if (!key.trim()) throw new Error(t.uploadNeedKey);
            const form = new FormData();
            form.append('file', file);
            const response = await fetch('/api/tools/seedance/upload', {
                method: 'POST',
                headers: { Authorization: `Bearer ${key.trim()}` },
                body: form,
            });
            const payload = await response.json().catch(() => null);
            if (!response.ok) {
                throw new Error(
                    m.shared.apiError(payload?.error?.message || payload?.message || t.uploadFailed(response.status)),
                );
            }
            if (typeof payload?.url !== 'string' || !/^https:\/\/\S+$/i.test(payload.url)) {
                throw new Error(t.uploadFailed(502));
            }
            return payload.url;
        },
        [key, m, t],
    );

    const onUpload = useCallback(
        async (files: FileList | null, multi: boolean) => {
            if (!files || !files.length) return;
            const limit = multi && isSdSpecialPublicModel(model) ? 2 : multi ? 9 : 1;
            const available = multi ? Math.max(0, limit - images.length) : 1;
            const arr = Array.from(files).slice(0, available);
            if (!arr.length) return;
            setErr('');
            setUploading(true);
            try {
                const urls = await Promise.all(arr.map((file) => uploadReference(file)));
                setImages((prev) => (multi ? [...prev, ...urls].slice(0, limit) : urls));
            } catch (e) {
                setErr(String(e instanceof Error ? e.message : e));
            } finally {
                setUploading(false);
            }
        },
        [images.length, model, uploadReference],
    );

    const onAudio = useCallback(
        async (files: FileList | null) => {
            const file = files?.[0];
            if (!file) return;
            setErr('');
            setUploading(true);
            try {
                setAudio(await uploadReference(file));
            } catch (e) {
                setErr(String(e instanceof Error ? e.message : e));
            } finally {
                setUploading(false);
            }
        },
        [uploadReference],
    );

    const generate = useCallback(async () => {
        if (!key.trim() || !model) return;
        setErr('');
        setVideoUrl('');
        setRaw('');
        setStatus('running');
        setProgress(t.submitting);
        // 未手改 JSON 时,提交用【实时表单状态】重建 —— 避免"上传图后 JSON 文本框还没同步"的竞态
        // (老实现只读文本框,上传与文本框刷新之间点生成就会漏掉图)。手改过 JSON 才用文本框内容。
        let body: Record<string, unknown>;
        if (manualEdit) {
            try {
                body = JSON.parse(bodyJson) as Record<string, unknown>;
                if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error(t.jsonInvalid);
            } catch {
                setErr(t.jsonInvalid);
                setStatus('error');
                setProgress('');
                return;
            }
        } else {
            const referenceImages = images.map((url) => url.trim()).filter(Boolean);
            if (!hasFormMedia(model, mode, referenceImages, audio.trim())) {
                setErr(t.needMedia);
                setStatus('error');
                setProgress('');
                return;
            }
            body = buildBody(model, mode, prompt, seconds, ratio, referenceImages, audio.trim(), resolution);
        }
        const headers = { Authorization: `Bearer ${key.trim()}`, 'Content-Type': 'application/json' };
        let taskId = '';
        try {
            const r = await fetch('/api/tools/seedance/submit', {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
            });
            const j = await r.json();
            if (!r.ok)
                throw new Error(
                    m.shared.apiError(j?.error?.message || j?.message || j?.error || t.submitFailed(r.status)),
                );
            taskId = j.task_id || j.id || j?.data?.task_id || j?.data?.id;
            if (typeof taskId !== 'string' || !taskId) throw new Error(t.noTaskId(JSON.stringify(j).slice(0, 200)));
        } catch (e) {
            setErr(String(e instanceof Error ? e.message : e));
            setStatus('error');
            setProgress('');
            return;
        }
        // 轮询(最多约 15 分钟)
        for (let i = 0; i < 150; i++) {
            await new Promise((r) => setTimeout(r, 6000));
            try {
                const pollPath = `/api/tools/seedance/poll/${encodeURIComponent(taskId)}`;
                const r = await fetch(pollPath, { headers, cache: 'no-store' });
                const j = await r.json();
                setRaw(JSON.stringify(j, null, 2));
                if (!r.ok) {
                    if (r.status === 429 || r.status >= 500) continue;
                    setErr(m.shared.apiError(j?.error?.message || j?.message || j?.error || t.submitFailed(r.status)));
                    setStatus('error');
                    setProgress('');
                    return;
                }
                const st = (findStatus(j) || '').toUpperCase();
                setProgress(t.progress(st || 'PROCESSING', (i + 1) * 6));
                if (['SUCCESS', 'COMPLETED', 'SUCCEEDED'].includes(st)) {
                    let url = findStr(j, 'video_url') || findStr(j, 'url') || findStr(j, 'result_url');
                    if (!url || /\/v1\/videos\/[^/]+\/content(?:[?#]|$)/.test(url)) {
                        // The rc.51 OpenAI-video plugins return status without an
                        // artifact URL. Use the authenticated content endpoint.
                        setProgress(t.fetchingVideo);
                        try {
                            const content = await fetch(`${pollPath}/content`, { headers, cache: 'no-store' });
                            if (!content.ok) throw new Error(t.doneNoUrl);
                            const type = content.headers.get('content-type')?.toLowerCase() || '';
                            if (!type.startsWith('video/') && !type.startsWith('application/octet-stream')) {
                                throw new Error(t.doneNoUrl);
                            }
                            const blob = await content.blob();
                            if (!blob.size) throw new Error(t.doneNoUrl);
                            url = URL.createObjectURL(blob);
                        } catch {
                            setErr(t.doneNoUrl);
                            setStatus('error');
                            setProgress('');
                            return;
                        }
                    }
                    setVideoUrl(url || '');
                    setStatus('done');
                    setProgress('');
                    return;
                }
                if (['FAILED', 'FAILURE', 'ERROR', 'CANCELED', 'CANCELLED', 'EXPIRED'].includes(st)) {
                    setErr(m.shared.apiError(j?.error?.message || j?.data?.error?.message || t.failed));
                    setStatus('error');
                    setProgress('');
                    return;
                }
            } catch {
                /* 单次轮询失败忽略,继续 */
            }
        }
        setErr(t.timeout);
        setStatus('error');
        setProgress('');
    }, [manualEdit, bodyJson, key, model, mode, prompt, seconds, ratio, images, audio, resolution, m, t]);

    const needImages = mode !== 'text';
    const imgCount = mode === 'frames' ? 2 : mode === 'multi' ? (src === 'special' ? 2 : 9) : 1;

    return (
        <div className="space-y-5">
            {/* Key */}
            <div className="rounded-lg border border-brand-border bg-surface p-4">
                <label className="block text-sm font-medium text-navy mb-1">{m.shared.apiKeyLabel}</label>
                <div className="flex gap-2">
                    <input
                        type={showKey ? 'text' : 'password'}
                        value={key}
                        onChange={(e) => {
                            setKey(e.target.value);
                            setImages([]);
                            setAudio('');
                            setManualEdit(false);
                            setBodyJson('');
                            setModels([]);
                            setModel('');
                            setSpecialResolutions({});
                            setVideoUrl('');
                            setRaw('');
                            setErr('');
                            setProgress('');
                            setStatus('idle');
                        }}
                        disabled={loadingModels || uploading || status === 'running'}
                        placeholder={m.shared.apiKeyPlaceholder}
                        className="flex-1 rounded border border-brand-border bg-paper px-3 py-2 text-sm font-mono"
                    />
                    <button
                        onClick={() => setShowKey((s) => !s)}
                        className="rounded border border-brand-border px-3 text-sm text-muted-ink"
                    >
                        {showKey ? m.shared.hide : m.shared.show}
                    </button>
                    <button
                        onClick={loadModels}
                        disabled={!key.trim() || loadingModels || uploading || status === 'running'}
                        className="rounded bg-brand-accent px-4 text-sm font-medium text-white disabled:opacity-50"
                    >
                        {loadingModels ? m.shared.loading : m.shared.loadModels}
                    </button>
                </div>
                <p className="m-0 mt-2 text-xs text-minor-ink">{t.keyNote}</p>
            </div>

            {models.length > 0 && (
                <>
                    {/* 模型 */}
                    <div className="rounded-lg border border-brand-border bg-surface p-4">
                        <label className="block text-sm font-medium text-navy mb-1">{m.shared.model}</label>
                        <select
                            value={model}
                            onChange={(e) => selectModel(e.target.value, models, specialResolutions)}
                            disabled={status === 'running' || loadingModels || uploading}
                            className="w-full rounded border border-brand-border bg-paper px-3 py-2 text-sm font-mono"
                        >
                            {grouped.map((g) => (
                                <optgroup key={g.source} label={sourceLabel(g.source)}>
                                    {g.ids.map((id) => (
                                        <option key={id} value={id}>
                                            {id}
                                        </option>
                                    ))}
                                </optgroup>
                            ))}
                        </select>
                        {src && (
                            <p className="m-0 mt-1 text-xs text-minor-ink">
                                {t.tierLine(
                                    sourceLabel(src),
                                    src === 'overseas' || src === 'reverse' ? 'seconds' : 'duration',
                                )}
                                {src === 'reverse' ? t.reverseDurationHint : ''}
                            </p>
                        )}
                    </div>

                    {/* 玩法 */}
                    <div className="rounded-lg border border-brand-border bg-surface p-4">
                        <label className="block text-sm font-medium text-navy mb-2">{t.playMode}</label>
                        <div className="flex flex-wrap gap-2 mb-3">
                            {modes.map((k) => (
                                <button
                                    key={k}
                                    onClick={() => {
                                        if (k === mode) return; // 再点当前玩法不清空已选素材
                                        setMode(k);
                                        setImages([]);
                                        setAudio('');
                                        setRatio(defaultRatio(model, k, ratio));
                                    }}
                                    disabled={uploading || status === 'running'}
                                    className={`rounded-full px-3 py-1 text-sm border ${mode === k ? 'bg-brand-accent text-white border-brand-accent' : 'border-brand-border text-muted-ink'}`}
                                    title={t.modes[k].hint}
                                >
                                    {t.modes[k].label}
                                </button>
                            ))}
                        </div>

                        <label className="block text-sm font-medium text-navy mb-1">{t.prompt}</label>
                        <textarea
                            value={prompt}
                            onChange={(e) => setPrompt(e.target.value)}
                            rows={2}
                            className="w-full rounded border border-brand-border bg-paper px-3 py-2 text-sm"
                        />
                        {mode === 'multi' && src === 'reverse' && (
                            <p className="m-0 mt-1 text-xs text-minor-ink">{t.multiHint}</p>
                        )}

                        <div className="flex flex-wrap gap-4 mt-3">
                            <div>
                                <label className="block text-xs text-muted-ink mb-1">{t.duration}</label>
                                <input
                                    value={seconds}
                                    onChange={(e) => setSeconds(e.target.value)}
                                    disabled={isOfficialFlash(model)}
                                    className="w-24 rounded border border-brand-border bg-paper px-2 py-1.5 text-sm"
                                />
                            </div>
                            <div>
                                <label className="block text-xs text-muted-ink mb-1">{t.ratio}</label>
                                <select
                                    value={ratio}
                                    onChange={(e) => setRatio(e.target.value)}
                                    disabled={fixedRatio}
                                    className="rounded border border-brand-border bg-paper px-2 py-1.5 text-sm"
                                >
                                    {availableRatios.map((r) => (
                                        <option key={r}>{r}</option>
                                    ))}
                                </select>
                            </div>
                            {availableResolutions.length > 0 && (
                                <div>
                                    <label className="block text-xs text-muted-ink mb-1">{m.image.resolution}</label>
                                    <select
                                        value={resolution}
                                        onChange={(e) => setResolution(e.target.value)}
                                        className="rounded border border-brand-border bg-paper px-2 py-1.5 text-sm"
                                    >
                                        {availableResolutions.map((r) => (
                                            <option key={r}>{r}</option>
                                        ))}
                                    </select>
                                </div>
                            )}
                        </div>

                        {needImages && (
                            <div className="mt-3">
                                <label className="block text-xs text-muted-ink mb-1">
                                    {mode === 'frames'
                                        ? t.framesLabel
                                        : mode === 'multi'
                                          ? t.multiLabel
                                          : t.singleLabel}
                                </label>
                                {src === 'special' && (
                                    <textarea
                                        aria-label={t.imageUrlsLabel}
                                        placeholder={t.imageUrlsLabel}
                                        value={images.join('\n')}
                                        disabled={uploading || status === 'running'}
                                        onChange={(e) => setImages(e.target.value.split('\n').slice(0, imgCount))}
                                        rows={imgCount > 1 ? 3 : 1}
                                        className="w-full rounded border border-brand-border bg-paper px-2 py-1.5 text-sm mb-2"
                                    />
                                )}
                                <input
                                    type="file"
                                    accept="image/*"
                                    multiple={imgCount > 1}
                                    disabled={uploading || status === 'running'}
                                    onChange={(e) => {
                                        void onUpload(e.target.files, imgCount > 1);
                                        e.currentTarget.value = '';
                                    }}
                                    className="text-xs"
                                />
                                {images.length > 0 && (
                                    <div className="flex flex-wrap gap-2 mt-2">
                                        {images.map((u, i) => (
                                            // eslint-disable-next-line @next/next/no-img-element
                                            <img
                                                key={i}
                                                src={u}
                                                alt={`img${i}`}
                                                className="h-14 w-14 rounded object-cover border border-brand-border"
                                            />
                                        ))}
                                        <button
                                            onClick={() => setImages([])}
                                            className="text-xs text-minor-ink underline self-end"
                                        >
                                            {t.clear}
                                        </button>
                                    </div>
                                )}
                            </div>
                        )}

                        {mode === 'audio' && (
                            <div className="mt-3">
                                <label className="block text-xs text-muted-ink mb-1">{t.audioLabel}</label>
                                <input
                                    type="file"
                                    accept="audio/*"
                                    disabled={uploading || status === 'running'}
                                    onChange={(e) => {
                                        void onAudio(e.target.files);
                                        e.currentTarget.value = '';
                                    }}
                                    className="text-xs block mb-1"
                                />
                                <input
                                    value={audio}
                                    disabled={uploading || status === 'running'}
                                    onChange={(e) => setAudio(e.target.value)}
                                    placeholder={t.audioPlaceholder}
                                    className="w-full rounded border border-brand-border bg-paper px-2 py-1.5 text-sm"
                                />
                            </div>
                        )}
                    </div>

                    {/* 请求 JSON(可改) */}
                    <div className="rounded-lg border border-brand-border bg-surface p-4">
                        <label className="block text-sm font-medium text-navy mb-1">{t.requestJson}</label>
                        <textarea
                            value={bodyJson}
                            onChange={(e) => {
                                setBodyJson(e.target.value);
                                setManualEdit(true);
                            }}
                            rows={10}
                            className="w-full rounded border border-brand-border bg-paper px-3 py-2 text-xs font-mono"
                            spellCheck={false}
                        />
                        <button
                            onClick={generate}
                            disabled={status === 'running' || loadingModels || uploading || !key.trim() || !model}
                            className="mt-3 rounded bg-brand-accent px-5 py-2 text-sm font-medium text-white disabled:opacity-50"
                        >
                            {status === 'running' ? m.shared.generating : t.generate}
                        </button>
                        {progress && <span className="ml-3 text-sm text-muted-ink">{progress}</span>}
                    </div>
                </>
            )}

            {err && (
                <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-700 whitespace-pre-wrap">
                    {err}
                </div>
            )}

            {videoUrl && (
                <div className="rounded-lg border border-brand-border bg-surface p-4">
                    <label className="block text-sm font-medium text-navy mb-2">{t.result}</label>
                    {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
                    <video src={videoUrl} controls className="w-full rounded border border-brand-border" />
                    <a
                        href={videoUrl}
                        download={videoUrl.startsWith('blob:') ? 'video.mp4' : undefined}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-2 inline-block text-sm text-brand-accent hover:underline break-all"
                    >
                        {videoUrl.startsWith('blob:') ? t.download : videoUrl}
                    </a>
                </div>
            )}

            {raw && (
                <details className="rounded-lg border border-brand-border bg-surface p-4">
                    <summary className="cursor-pointer text-sm font-medium text-navy">{t.rawDebug}</summary>
                    <pre className="mt-2 overflow-auto text-xs text-muted-ink">{raw}</pre>
                </details>
            )}
        </div>
    );
}
