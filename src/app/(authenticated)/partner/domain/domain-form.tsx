'use client';

import { ApiDomainForm } from './api-domain-form';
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
    already_bound?: boolean;
    txt_ok: boolean;
    txt_status?: 'matched' | 'missing' | 'mismatch' | 'lookup_error';
    cname_ok: boolean;
    txt_records?: string[];
    cname_records?: string[];
}

interface HttpsStatus {
    domain: string | null;
    ready: boolean;
}

export function PartnerDomainForm({
    embedded = false,
    initialHttpsStatus,
}: {
    embedded?: boolean;
    initialHttpsStatus?: HttpsStatus;
}) {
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
    const [notice, setNotice] = useState('');
    const [copiedField, setCopiedField] = useState('');
    const [checkingHttps, setCheckingHttps] = useState(false);
    const [httpsStatus, setHttpsStatus] = useState<HttpsStatus | null>(null);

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
        setNotice('');
        setCopiedField('');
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
            if (data.already_bound) setNotice(m.domain.alreadyBound);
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
        setNotice('');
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
                if (data.error === 'claim_changed' || data.error === 'no_pending_domain') await fetchInfo();
                return;
            }
            setVerifyResult(data);
            if (data.verified || data.already_bound) {
                await fetchInfo();
                if (embedded) router.refresh();
            }
        } catch {
            setError(m.common.saveFailed);
        } finally {
            setVerifying(false);
        }
    };

    const handleCheckHttps = async () => {
        if (checkingHttps) return;
        setCheckingHttps(true);
        setError('');
        try {
            const res = await fetch('/api/partner/domain', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'check_https' }),
            });
            const data = await res.json();
            if (!res.ok) {
                setError(data.message || data.error || m.common.loadFailed);
                return;
            }
            setHttpsStatus({ domain: data.domain, ready: data.https_ready });
            if (embedded) router.refresh();
        } catch {
            setError(m.common.loadFailed);
        } finally {
            setCheckingHttps(false);
        }
    };

    const copyRecord = async (field: string, value: string) => {
        try {
            await navigator.clipboard.writeText(value);
            setCopiedField(field);
        } catch {
            setError(m.domain.copyFailed);
        }
    };

    const records = info?.pending ? [info.pending.txt, info.pending.cname] : [];
    const domain = info?.primary_domain;
    const status = httpsStatus?.domain === domain ? httpsStatus : initialHttpsStatus;
    const httpsReady = status?.domain === domain ? status?.ready : undefined;
    const verifyMessage = verifyResult?.already_bound
        ? m.domain.alreadyBound
        : verifyResult?.verified
          ? m.domain.verified
          : verifyResult?.txt_status === 'missing'
            ? m.domain.txtMissing
            : verifyResult?.txt_status === 'mismatch'
              ? m.domain.txtMismatch
              : verifyResult?.txt_status === 'lookup_error'
                ? m.domain.txtLookupError
                : m.domain.txtFailed;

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
                                <p className="break-all font-mono text-portal-ink">{info.primary_domain}</p>
                                <p
                                    role="status"
                                    className={`mt-2 text-sm ${httpsReady ? 'text-status-success-text' : 'text-portal-muted'}`}
                                >
                                    {httpsReady === true
                                        ? m.domain.httpsReady
                                        : httpsReady === false
                                          ? m.domain.httpsPending
                                          : m.domain.bound}
                                </p>
                                <div className="mt-3 flex flex-wrap gap-2">
                                    <button
                                        type="button"
                                        onClick={handleCheckHttps}
                                        disabled={checkingHttps || saving || verifying}
                                        className="min-h-11 rounded-lg border border-portal-line px-3 text-sm font-medium text-portal-ink hover:bg-portal-soft focus-visible:outline-2 focus-visible:outline-brand-accent disabled:opacity-50"
                                    >
                                        {checkingHttps ? m.domain.checkingHttps : m.domain.checkHttps}
                                    </button>
                                    {httpsReady && (
                                        <a
                                            href={`https://${info.primary_domain}`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="inline-flex min-h-11 items-center rounded-lg px-3 text-sm font-medium text-brand-accent hover:underline focus-visible:outline-2 focus-visible:outline-brand-accent"
                                        >
                                            {m.domain.visitSite}
                                        </a>
                                    )}
                                </div>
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
                                                <dt className="text-portal-muted">{m.domain.fullHost}</dt>
                                                <dd className="min-w-0">
                                                    <p className="break-all font-mono text-portal-ink">{record.host}</p>
                                                    <button
                                                        type="button"
                                                        aria-label={`${m.domain.copy} ${record.type} ${m.domain.colHost}`}
                                                        onClick={() => copyRecord(`${record.type}-host`, record.host)}
                                                        className="min-h-11 px-1 font-medium text-brand-accent hover:underline focus-visible:outline-2 focus-visible:outline-brand-accent"
                                                    >
                                                        {copiedField === `${record.type}-host`
                                                            ? m.domain.copied
                                                            : m.domain.copy}
                                                    </button>
                                                </dd>
                                                <dt className="text-portal-muted">{m.domain.colValue}</dt>
                                                <dd className="min-w-0">
                                                    <p className="break-all font-mono text-portal-ink">
                                                        {record.value}
                                                    </p>
                                                    <button
                                                        type="button"
                                                        aria-label={`${m.domain.copy} ${record.type} ${m.domain.colValue}`}
                                                        onClick={() => copyRecord(`${record.type}-value`, record.value)}
                                                        className="min-h-11 px-1 font-medium text-brand-accent hover:underline focus-visible:outline-2 focus-visible:outline-brand-accent"
                                                    >
                                                        {copiedField === `${record.type}-value`
                                                            ? m.domain.copied
                                                            : m.domain.copy}
                                                    </button>
                                                </dd>
                                                <dt className="text-portal-muted">{m.domain.colTtl}</dt>
                                                <dd className="font-mono text-portal-ink">{record.ttl}</dd>
                                            </dl>
                                            <p className="mt-2 text-portal-muted">
                                                {record.type === 'TXT' ? m.domain.txtPurpose : m.domain.cnamePurpose}
                                            </p>
                                        </li>
                                    ))}
                                </ul>
                                <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
                                    {m.domain.autoSuffixHint}
                                </p>
                                <p className="mt-2 text-xs text-portal-muted">{m.domain.hostHint}</p>
                                <p className="mt-1 text-xs text-portal-muted">{m.domain.apexHint}</p>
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
                        {notice && (
                            <p className="rounded-lg bg-status-success-bg p-3 text-sm text-status-success-text">
                                {notice}
                            </p>
                        )}
                        {verifyResult && (
                            <div
                                className={`rounded-lg p-3 text-sm ${verifyResult.verified || verifyResult.already_bound ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200' : 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200'}`}
                            >
                                <div>{verifyMessage}</div>
                                {verifyResult.verified && (
                                    <p className="mt-1">
                                        {verifyResult.cname_ok ? m.domain.cnameMatched : m.domain.cnameUnconfirmed}
                                    </p>
                                )}
                                {!verifyResult.verified &&
                                    !verifyResult.already_bound &&
                                    verifyResult.txt_status === 'mismatch' &&
                                    verifyResult.txt_records &&
                                    verifyResult.txt_records.length > 0 && (
                                        <div className="mt-1 break-all font-mono">
                                            {m.domain.detectedTxt} {verifyResult.txt_records.join(', ')}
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
                    <ApiDomainForm website={domain} />
                </div>
            )}
        </div>
    );
}
