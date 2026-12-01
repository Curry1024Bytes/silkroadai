'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { useMessages } from '@/lib/i18n/client';
import { partnerMessages } from '@/lib/i18n/messages/partner';

interface PendingClaim {
    domain: string;
    txt: { host: string; type: string; value: string; ttl: number };
    cname: { host: string; type: string; value: string; ttl: number };
}

interface DomainInfo {
    primary_domain: string | null;
    domains: string[];
    cname_target: string;
    pending: PendingClaim | null;
}

interface VerifyResult {
    verified: boolean;
    txt_ok: boolean;
    cname_ok: boolean;
    txt_records?: string[];
    cname_records?: string[];
}

export function PartnerDomainForm({ embedded = false }: { embedded?: boolean }) {
    const router = useRouter();
    const fieldId = useId();
    const m = useMessages(partnerMessages);
    const [info, setInfo] = useState<DomainInfo | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [newDomain, setNewDomain] = useState('');
    const [saving, setSaving] = useState(false);
    const [verifying, setVerifying] = useState(false);
    const [verifyResult, setVerifyResult] = useState<VerifyResult | null>(null);

    const fetchInfo = useCallback(
        (signal?: AbortSignal) =>
            fetch('/api/partner/domain', { signal })
                .then(async (res) => {
                    const data = await res.json();
                    if (signal?.aborted) return;
                    if (res.ok) setInfo(data);
                    else setError(data.message || data.error || m.common.loadFailed);
                })
                .catch(() => {
                    if (!signal?.aborted) setError(m.common.loadFailed);
                })
                .finally(() => {
                    if (!signal?.aborted) setLoading(false);
                }),
        [m.common.loadFailed],
    );

    useEffect(() => {
        const controller = new AbortController();
        void fetchInfo(controller.signal);
        return () => controller.abort();
    }, [fetchInfo]);

    const handleBind = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (saving || verifying || !newDomain.trim()) return;
        setSaving(true);
        setError('');
        setVerifyResult(null);
        try {
            const res = await fetch('/api/partner/domain', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ domain: newDomain.trim() }),
            });
            const data = await res.json();
            if (!res.ok) {
                setError(data.message || data.error || m.common.saveFailed);
                return;
            }
            setNewDomain('');
            await fetchInfo();
            if (embedded) router.refresh();
        } catch {
            setError(m.common.saveFailed);
        } finally {
            setSaving(false);
        }
    };

    const handleVerify = async () => {
        if (saving || verifying) return;
        setVerifying(true);
        setVerifyResult(null);
        setError('');
        try {
            const res = await fetch('/api/partner/domain', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'verify' }),
            });
            const data = await res.json();
            if (!res.ok) {
                setError(data.message || data.error || m.common.saveFailed);
                return;
            }
            setVerifyResult(data);
            if (data.verified) {
                await fetchInfo();
                if (embedded) router.refresh();
            }
        } catch {
            setError(m.common.saveFailed);
        } finally {
            setVerifying(false);
        }
    };

    const records = info?.pending ? [info.pending.txt, info.pending.cname] : [];

    return (
        <div className={embedded ? 'min-w-0 space-y-4' : 'mx-auto max-w-2xl space-y-5 p-4 sm:p-6'}>
            {!embedded && (
                <div>
                    <h1 className="text-2xl font-bold text-portal-ink">{m.domain.title}</h1>
                    <p className="mt-1 text-sm text-portal-muted">{m.domain.intro}</p>
                </div>
            )}
            {loading && !info && (
                <p role="status" className="text-sm text-portal-muted">
                    {m.common.loading}
                </p>
            )}

            {error && (
                <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
                    <p role="alert" className="min-w-0 flex-1 break-words">
                        {error}
                    </p>
                    <button
                        type="button"
                        aria-label={m.common.close}
                        onClick={() => setError('')}
                        className="min-h-11 min-w-11 rounded-lg focus-visible:outline-2 focus-visible:outline-brand-accent"
                    >
                        ✕
                    </button>
                </div>
            )}

            {(!loading || info) && (
                <div className="space-y-4">
                    <div className="rounded-xl border border-portal-line bg-portal-panel p-4 sm:p-5">
                        <h2 className="mb-2 text-sm font-semibold text-portal-ink">{m.domain.current}</h2>
                        {info?.primary_domain ? (
                            <>
                                <a
                                    href={`https://${info.primary_domain}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="break-all font-mono text-portal-ink underline decoration-portal-line underline-offset-2 hover:text-brand-accent"
                                >
                                    {info.primary_domain}
                                </a>
                                <p className="mt-2 text-xs text-portal-muted">{m.domain.bound}</p>
                            </>
                        ) : (
                            <p className="text-sm text-portal-muted">{m.domain.none}</p>
                        )}
                    </div>

                    {info?.pending && (
                        <div className="space-y-4 rounded-xl border border-portal-line bg-portal-panel p-4 sm:p-5">
                            <div>
                                <h2 className="text-sm font-semibold text-portal-ink">{m.domain.pending}</h2>
                                <p className="mt-1 break-all font-mono text-sm text-portal-ink">
                                    {info.pending.domain}
                                </p>
                            </div>
                            <div>
                                <h3 className="mb-2 text-xs font-medium text-portal-muted">{m.domain.addRecord}</h3>
                                <ul className="grid min-w-0 gap-3 md:grid-cols-2">
                                    {records.map((record) => (
                                        <li
                                            key={record.type}
                                            className="min-w-0 rounded-lg border border-portal-line bg-portal-soft p-3 text-xs"
                                        >
                                            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                                                <dt className="text-portal-muted">{m.domain.colType}</dt>
                                                <dd className="font-mono font-semibold text-portal-ink">
                                                    {record.type}
                                                </dd>
                                                <dt className="text-portal-muted">{m.domain.colHost}</dt>
                                                <dd className="break-all font-mono text-portal-ink">{record.host}</dd>
                                                <dt className="text-portal-muted">{m.domain.colValue}</dt>
                                                <dd className="break-all font-mono text-portal-ink">{record.value}</dd>
                                                <dt className="text-portal-muted">{m.domain.colTtl}</dt>
                                                <dd className="font-mono text-portal-ink">{record.ttl}</dd>
                                            </dl>
                                            <p className="mt-2 text-portal-muted">
                                                {record.type === 'TXT' ? m.domain.txtPurpose : m.domain.cnamePurpose}
                                            </p>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                            <div>
                                <h3 className="mb-2 text-xs font-medium text-portal-muted">{m.domain.verify}</h3>
                                <button
                                    type="button"
                                    onClick={handleVerify}
                                    disabled={verifying || saving || loading}
                                    className="min-h-11 rounded-lg bg-brand-accent px-4 py-2 text-sm font-medium text-white hover:bg-brand-accent-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-accent disabled:opacity-50"
                                >
                                    {verifying ? m.domain.verifying : m.domain.verifyButton}
                                </button>
                            </div>
                        </div>
                    )}

                    <div role="status">
                        {verifyResult && (
                            <div
                                className={`rounded-lg p-3 text-xs ${verifyResult.verified ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200' : 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200'}`}
                            >
                                <div>{verifyResult.verified ? m.domain.verified : m.domain.txtFailed}</div>
                                {verifyResult.txt_records && verifyResult.txt_records.length > 0 && (
                                    <div className="mt-1 break-all font-mono">
                                        TXT: {verifyResult.txt_records.join(', ')}
                                    </div>
                                )}
                                {verifyResult.cname_records && verifyResult.cname_records.length > 0 && (
                                    <div className="mt-1 break-all font-mono">
                                        CNAME: {verifyResult.cname_records.join(', ')}
                                    </div>
                                )}
                            </div>
                        )}
                    </div>

                    <form
                        className="rounded-xl border border-portal-line bg-portal-soft p-4 sm:p-5"
                        onSubmit={handleBind}
                    >
                        <label htmlFor={fieldId} className="mb-3 block text-sm font-semibold text-portal-ink">
                            {m.domain.newDomain}
                        </label>
                        <div className="flex min-w-0 flex-col gap-3 sm:flex-row">
                            <input
                                id={fieldId}
                                aria-describedby={fieldId + '-note'}
                                type="text"
                                autoCapitalize="none"
                                autoComplete="off"
                                spellCheck={false}
                                value={newDomain}
                                onChange={(e) => setNewDomain(e.target.value)}
                                placeholder={m.domain.domainPlaceholder}
                                className="min-h-11 w-full min-w-0 flex-1 rounded-lg border border-portal-line bg-portal-canvas px-3 py-2 font-mono text-base text-portal-ink focus:outline-none focus:ring-2 focus:ring-brand-accent/50 sm:text-sm"
                            />
                            <button
                                type="submit"
                                disabled={saving || verifying || loading || !newDomain.trim()}
                                className="min-h-11 rounded-lg bg-brand-accent px-4 py-2 text-sm font-medium text-white hover:bg-brand-accent-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-accent disabled:opacity-50"
                            >
                                {saving ? m.domain.binding : m.domain.bind}
                            </button>
                        </div>
                        <p id={fieldId + '-note'} className="mt-2 text-xs text-portal-muted">
                            {m.domain.note}
                        </p>
                    </form>
                </div>
            )}
        </div>
    );
}
