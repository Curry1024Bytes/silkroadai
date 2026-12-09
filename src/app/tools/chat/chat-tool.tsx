'use client';

import { useCallback, useRef, useState } from 'react';
import { useMessages } from '@/lib/i18n/client';
import { toolsMessages } from '@/lib/i18n/messages/tools';
import { chatErrorMessage, readChatStream } from './read-chat-stream';

type Msg = { role: 'user' | 'assistant'; content: string };

export function ChatTool() {
    const m = useMessages(toolsMessages);
    const [key, setKey] = useState('');
    const [showKey, setShowKey] = useState(false);
    const [models, setModels] = useState<string[]>([]);
    const [loadingModels, setLoadingModels] = useState(false);
    const [model, setModel] = useState('');
    const [msgs, setMsgs] = useState<Msg[]>([]);
    const [input, setInput] = useState('');
    const [sending, setSending] = useState(false);
    const [err, setErr] = useState('');
    const boxRef = useRef<HTMLDivElement>(null);

    const loadModels = useCallback(async () => {
        if (!key.trim() || loadingModels || sending) return;
        setErr('');
        setLoadingModels(true);
        try {
            const r = await fetch('/api/tools/chat/models', { headers: { Authorization: `Bearer ${key.trim()}` } });
            const j = await r.json();
            if (!r.ok) throw new Error(m.shared.apiError(chatErrorMessage(j) || m.shared.loadFailed));
            const ms: string[] = j.models || [];
            if (!ms.length) throw new Error(m.chat.noModels);
            setModels(ms);
            setModel(ms[0]);
        } catch (e) {
            setErr(String(e instanceof Error ? e.message : e));
            setModels([]);
            setModel('');
        } finally {
            setLoadingModels(false);
        }
    }, [key, loadingModels, sending, m]);

    const send = useCallback(async () => {
        const text = input.trim();
        if (!text || sending || loadingModels || !model || !key.trim()) return;
        setErr('');
        const next: Msg[] = [...msgs, { role: 'user', content: text }];
        setMsgs([...next, { role: 'assistant', content: '' }]);
        setInput('');
        setSending(true);
        try {
            const r = await fetch('/api/tools/chat/stream', {
                method: 'POST',
                headers: { Authorization: `Bearer ${key.trim()}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ model, messages: next, stream: true }),
            });
            if (!r.ok || !r.body) {
                const j = await r.json().catch(() => ({}));
                throw new Error(m.shared.apiError(chatErrorMessage(j) || m.shared.requestFailed(r.status)));
            }
            const content = await readChatStream(
                r,
                (acc) => {
                    setMsgs((prev) => [...prev.slice(0, -1), { role: 'assistant', content: acc }]);
                    boxRef.current?.scrollTo({ top: boxRef.current.scrollHeight });
                },
                m.chat.streamInterrupted,
            );
            if (!content) {
                setErr(m.chat.noContent);
                setMsgs((prev) => prev.slice(0, -1));
            }
        } catch (e) {
            setErr(String(e instanceof Error ? e.message : e));
            setMsgs((prev) =>
                prev.length && prev[prev.length - 1].role === 'assistant' && !prev[prev.length - 1].content
                    ? prev.slice(0, -1)
                    : prev,
            );
        } finally {
            setSending(false);
        }
    }, [input, sending, loadingModels, model, msgs, key, m]);

    return (
        <div className="space-y-5">
            {/* Key */}
            <div className="rounded-lg border border-brand-border bg-surface p-4">
                <label className="block text-sm font-medium text-navy mb-1">{m.shared.apiKeyLabel}</label>
                <div className="flex gap-2">
                    <input
                        type={showKey ? 'text' : 'password'}
                        value={key}
                        disabled={loadingModels || sending}
                        onChange={(e) => {
                            setKey(e.target.value);
                            setModels([]);
                            setModel('');
                            setMsgs([]);
                            setErr('');
                        }}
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
                        disabled={!key.trim() || loadingModels || sending}
                        className="rounded bg-brand-accent px-4 text-sm font-medium text-white disabled:opacity-50"
                    >
                        {loadingModels ? m.shared.loading : m.shared.loadModels}
                    </button>
                </div>
                <p className="m-0 mt-2 text-xs text-minor-ink">{m.shared.keyNote}</p>
            </div>

            {models.length > 0 && (
                <>
                    <div className="rounded-lg border border-brand-border bg-surface p-4 flex items-center gap-3 flex-wrap">
                        <label className="text-sm font-medium text-navy">{m.shared.model}</label>
                        <select
                            value={model}
                            disabled={loadingModels || sending}
                            onChange={(e) => setModel(e.target.value)}
                            className="rounded border border-brand-border bg-paper px-3 py-2 text-sm font-mono flex-1 min-w-48"
                        >
                            {models.map((id) => (
                                <option key={id} value={id}>
                                    {id}
                                </option>
                            ))}
                        </select>
                        <button
                            onClick={() => setMsgs([])}
                            disabled={sending}
                            className="rounded border border-brand-border px-3 py-2 text-sm text-muted-ink"
                        >
                            {m.chat.newChat}
                        </button>
                    </div>

                    {/* 对话区 */}
                    <div
                        ref={boxRef}
                        className="rounded-lg border border-brand-border bg-surface p-4 min-h-40 max-h-[480px] overflow-auto space-y-3"
                    >
                        {msgs.length === 0 && <p className="m-0 text-sm text-minor-ink">{m.chat.emptyHint}</p>}
                        {msgs.map((msg, i) => (
                            <div key={i} className={msg.role === 'user' ? 'text-right' : 'text-left'}>
                                <div
                                    className={`inline-block rounded-lg px-3 py-2 text-sm whitespace-pre-wrap text-left max-w-[85%] ${
                                        msg.role === 'user'
                                            ? 'bg-brand-accent text-white'
                                            : 'bg-paper border border-brand-border text-ink'
                                    }`}
                                >
                                    {msg.content || (sending && i === msgs.length - 1 ? '…' : '')}
                                </div>
                            </div>
                        ))}
                    </div>

                    {/* 输入 */}
                    <div className="rounded-lg border border-brand-border bg-surface p-4">
                        <textarea
                            value={input}
                            onChange={(e) => setInput(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                                    e.preventDefault();
                                    send();
                                }
                            }}
                            rows={2}
                            placeholder={m.chat.placeholder}
                            className="w-full rounded border border-brand-border bg-paper px-3 py-2 text-sm"
                        />
                        <button
                            onClick={send}
                            disabled={sending || loadingModels || !input.trim()}
                            className="mt-2 rounded bg-brand-accent px-5 py-2 text-sm font-medium text-white disabled:opacity-50"
                        >
                            {sending ? m.shared.generating : m.chat.send}
                        </button>
                    </div>
                </>
            )}

            {err && (
                <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-700 whitespace-pre-wrap">
                    {err}
                </div>
            )}
        </div>
    );
}
