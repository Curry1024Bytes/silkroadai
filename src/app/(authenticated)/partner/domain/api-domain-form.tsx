'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useLocale } from '@/lib/i18n/client';

type Info = {
    origin: string;
    previous: { origin: string; until: string } | null;
    cname: string;
    pending: { domain: string; txt: string; verified: boolean } | null;
};

export function relativeApiRecordHosts(domain: string, website?: string | null) {
    const host = domain.trim().toLowerCase().replace(/\.$/, '');
    const zone = website?.trim().toLowerCase().replace(/\.$/, '');
    if (!zone || !host.endsWith(`.${zone}`)) return null;
    const relative = host.slice(0, -(zone.length + 1));
    if (!relative || relative.includes('.')) return null;
    return {
        txt: `_llmroute-verify.${relative}`,
        cname: relative,
    };
}

const endpoint = '/api/partner/api-domain';
const primary =
    'min-h-11 rounded-lg bg-brand-accent px-4 py-2 text-sm font-medium text-white hover:bg-brand-accent-strong disabled:opacity-50';

async function readInfo(signal?: AbortSignal): Promise<Info | null> {
    const res = await fetch(endpoint, { signal, cache: 'no-store' });
    if (res.status === 403) return null;
    if (!res.ok) throw new Error();
    return res.json();
}

export function ApiDomainForm({ website }: { website?: string | null }) {
    const router = useRouter();
    const en = useLocale() === 'en';
    const [info, setInfo] = useState<Info | null>(null);
    const [domain, setDomain] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const errors: Record<string, string> = {
        invalid_domain: en ? 'Enter a hostname without a protocol or path.' : '只填写域名，不含协议、端口或路径。',
        taken: en ? 'This hostname is reserved or already bound.' : '该域名已被占用或保留，请使用独立的 API 域名。',
        changed: en ? 'Settings changed. Refresh and retry.' : '配置已变更，请刷新后重试。',
        expired: en ? 'Cancel and request new DNS records.' : '验证记录已过期，请取消后重新申请。',
        txt_pending: en
            ? 'TXT not matched yet. Check DNS and retry.'
            : 'TXT 记录暂未匹配，请核对解析，等待生效后重试。',
        https_pending: en
            ? 'HTTPS is not ready. Retry after DNS and certificate setup.'
            : 'HTTPS 尚未接通，请确认解析并等待证书签发后重试。',
        grace: en ? 'Wait for the previous migration to finish.' : '上次换绑还在过渡期，请等过渡期结束再启用新地址。',
        failed: en
            ? 'Could not load or save the API domain. Refresh to retry.'
            : 'API 域名读取或保存失败，请刷新重试。',
    };
    useEffect(() => {
        const controller = new AbortController();
        void readInfo(controller.signal)
            .then((data) => {
                if (!controller.signal.aborted) setInfo(data);
            })
            .catch(() => {
                if (!controller.signal.aborted) setError('failed');
            });
        return () => controller.abort();
    }, []);
    async function submit(action: 'claim' | 'verify' | 'activate' | 'cancel') {
        if (busy) return;
        setBusy(true);
        setError('');
        try {
            const result = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action, domain: info?.pending?.domain ?? domain }),
            });
            if (!result.ok) setError((await result.json()).error || 'failed');
            else {
                setDomain('');
                router.refresh();
            }
            setInfo(await readInfo());
        } catch {
            setError('failed');
        } finally {
            setBusy(false);
        }
    }
    if (!info && !error) return null;
    const pending = info?.pending;
    const relativeHosts = pending ? relativeApiRecordHosts(pending.domain, website) : null;
    return (
        <section className="space-y-3 rounded-xl border border-portal-line bg-portal-panel p-4 text-sm text-portal-ink sm:p-5">
            <h2 className="font-semibold">{en ? 'Customer API domain' : '客户 API 域名'}</h2>
            {info && (
                <>
                    <p className="text-portal-muted">
                        {en
                            ? 'Shown on API Keys, documentation and model pages'
                            : '客户的 API Key 页面、文档和模型广场当前显示'}
                    </p>
                    <code className="block select-all break-all rounded-lg bg-portal-soft p-3">{info.origin}</code>
                    {info.previous && (
                        <p className="break-all text-portal-muted">
                            {info.previous.origin} {en ? 'remains available until' : '可继续使用至'}{' '}
                            {new Date(info.previous.until).toLocaleString(en ? 'en-US' : 'zh-CN', {
                                timeZone: 'Asia/Shanghai',
                            })}{' '}
                            (UTC+8)
                        </p>
                    )}
                    {pending ? (
                        <>
                            <p>
                                {en ? 'Add these DNS records and keep them in place:' : '请添加并保留下列 DNS 记录：'}
                            </p>
                            <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
                                {en
                                    ? 'If your DNS panel automatically appends the selected zone suffix, enter the relative host shown below. Do not paste the full hostname again, or it will become a double-suffix record.'
                                    : '如果 DNS 面板会自动补上当前区域的域名后缀，请填写下方的相对主机记录，不要再次粘贴完整域名，否则会生成双后缀记录。'}
                            </p>
                            <dl className="space-y-2 rounded-lg bg-portal-soft p-3 font-mono text-xs">
                                {[
                                    ['TXT', `_llmroute-verify.${pending.domain}`, pending.txt, relativeHosts?.txt],
                                    ['CNAME', pending.domain, info.cname, relativeHosts?.cname],
                                ].map(([type, host, value, relativeHost]) => (
                                    <div key={type} className="break-all">
                                        <dt className="text-portal-muted">
                                            {type} · {en ? 'full hostname' : '完整记录名'}
                                        </dt>
                                        <dd className="mt-1 select-all">{host}</dd>
                                        {relativeHost && (
                                            <>
                                                <dt className="mt-2 text-amber-700 dark:text-amber-300">
                                                    {en
                                                        ? 'DNS host field (auto suffix panels)'
                                                        : 'DNS 主机记录（自动补后缀的面板）'}
                                                </dt>
                                                <dd className="mt-1 select-all text-amber-800 dark:text-amber-200">
                                                    {relativeHost}
                                                </dd>
                                            </>
                                        )}
                                        <dt className="mt-2 text-portal-muted">{en ? 'record value' : '记录值'}</dt>
                                        <dd className="mt-1 select-all">{value}</dd>
                                    </div>
                                ))}
                            </dl>
                            {pending.verified && (
                                <p className="text-portal-muted">
                                    {en
                                        ? 'DNS verified. After HTTPS is ready, activate to update all examples. Customers have 7 days to switch.'
                                        : '归属验证通过。HTTPS 就绪后，启用将同步切换客户显示的地址。请通知客户在 7 天内更新客户端。'}
                                </p>
                            )}
                            <div className="flex flex-wrap gap-2">
                                <button
                                    type="button"
                                    className={primary}
                                    disabled={busy}
                                    onClick={() => submit(pending.verified ? 'activate' : 'verify')}
                                >
                                    {pending.verified
                                        ? en
                                            ? 'Check HTTPS and activate'
                                            : '检查 HTTPS 并启用'
                                        : en
                                          ? 'Verify DNS'
                                          : '验证 DNS'}
                                </button>
                                <button
                                    type="button"
                                    disabled={busy}
                                    className="min-h-11 px-3 text-portal-muted"
                                    onClick={() => submit('cancel')}
                                >
                                    {en ? 'Cancel request' : '取消申请'}
                                </button>
                            </div>
                        </>
                    ) : (
                        <form
                            className="flex flex-col gap-2 sm:flex-row"
                            onSubmit={(e) => {
                                e.preventDefault();
                                void submit('claim');
                            }}
                        >
                            <input
                                className="min-h-11 min-w-0 flex-1 rounded-lg border border-portal-line bg-portal-canvas px-3 font-mono"
                                aria-label={en ? 'New API domain' : '新 API 域名'}
                                autoCapitalize="none"
                                spellCheck={false}
                                value={domain}
                                disabled={busy}
                                onChange={(e) => setDomain(e.target.value)}
                                placeholder={`api.${website || 'example.com'}`}
                            />
                            <button className={primary} disabled={busy || !domain.trim()}>
                                {en ? 'Get DNS records' : '获取解析记录'}
                            </button>
                        </form>
                    )}
                </>
            )}
            {error && (
                <p role="alert" className="text-status-error-text">
                    {errors[error] ?? errors.failed}
                </p>
            )}
        </section>
    );
}
