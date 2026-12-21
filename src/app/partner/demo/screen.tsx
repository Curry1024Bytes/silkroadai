'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlaskConical, LogOut } from 'lucide-react';
import { PartnerDemoView } from '@/components/partner/demo/PartnerDemoView';
import { simulateDemo } from '@/lib/partner/demo-simulation';
import type { DemoInfo, DemoModel, DemoTab } from '@/lib/partner/demo-types';
import { intlLocale, type Locale } from '@/lib/i18n';
import { BIZ_TZ_NAME } from '@/lib/time/biz-day';
import { switchPartnerView } from './actions';

const endpoint = '/api/partner/demo';
type Props = { initial: DemoInfo | null; locale: Locale; initialTab: DemoTab };

export function DemoScreen({ initial, locale, initialTab }: Props) {
    const zh = locale === 'zh';
    const [info, setInfo] = useState(initial);
    const [offline, setOffline] = useState(false);
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);
    const submitting = useRef(false);
    const session = info?.session;
    const now = info?.now;
    const ledger = useMemo(() => (session && now ? simulateDemo(session, now) : null), [session, now]);
    const initialSeed = initial?.session?.seed;
    const apply = useCallback(
        (next: DemoInfo) => {
            // Re-check access on the demo-only page after a reset or a change of signed-in owner.
            if (!next.session || next.status === 'expired' || next.status === 'off') {
                setInfo(null);
                return;
            }
            if (next.session.seed !== initialSeed) {
                window.location.reload();
                return;
            }
            // Late polls must never undo a manual call, reset, expiry or revocation.
            setInfo((prev) => {
                if (!prev || next.revision < prev.revision || (next.revision === prev.revision && next.now < prev.now))
                    return prev;
                return next;
            });
            setOffline(false);
        },
        [initialSeed],
    );
    const active = !!session;
    useEffect(() => {
        if (!active) return;
        let stopped = false;
        let polling = false;
        async function refresh() {
            if (stopped || polling || document.hidden || submitting.current) return;
            polling = true;
            try {
                const response = await fetch(endpoint, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
                if (stopped) return;
                if (response.status === 403 || response.status === 401) {
                    setInfo(null);
                    return;
                }
                if (!response.ok) throw new Error();
                const next: DemoInfo = await response.json();
                if (!stopped) apply(next);
            } catch {
                if (!stopped) setOffline(true);
            } finally {
                polling = false;
            }
        }
        const timer = window.setInterval(refresh, 5000);
        document.addEventListener('visibilitychange', refresh);
        window.addEventListener('pageshow', refresh);
        return () => {
            stopped = true;
            window.clearInterval(timer);
            document.removeEventListener('visibilitychange', refresh);
            window.removeEventListener('pageshow', refresh);
        };
    }, [active, apply]);

    useEffect(() => {
        if (!session || !now) return;
        // Browser timers are limited to 2^31-1 ms, shorter than a 30-day demo.
        let timer: number;
        function expireAfter(left: number) {
            const delay = Math.min(left, 2_147_483_647);
            timer = window.setTimeout(() => {
                if (left > delay) expireAfter(left - delay);
                else setInfo(null);
            }, delay);
        }
        expireAfter(session.expiresAt - now);
        return () => window.clearTimeout(timer);
    }, [session, now]);

    async function call(customerId: number, model: DemoModel) {
        if (submitting.current || !info || !session || offline) return;
        submitting.current = true;
        setBusy(true);
        setNotice('');
        try {
            const response = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                cache: 'no-store',
                body: JSON.stringify({ customerId, model, seed: session.seed, revision: info.revision }),
                signal: AbortSignal.timeout(10000),
            });
            if (response.status === 403 || response.status === 401) {
                setInfo(null);
                return;
            }
            if (response.status === 409) {
                setNotice(zh ? '演示状态已变更，请刷新后再试。' : 'Demo changed. Refresh before retrying.');
                return;
            }
            if (response.status === 429) {
                setNotice(
                    zh
                        ? '手动模拟已达上限，请联系管理员重置。'
                        : 'Manual limit reached. Ask the administrator to reset this demo.',
                );
                return;
            }
            if (!response.ok) throw new Error();
            const next: DemoInfo = await response.json();
            apply(next);
            if (!next.session) return;
            const last = simulateDemo(next.session, next.now).events.at(-1);
            if (!last || last.kind !== 'consume') {
                setNotice(zh ? '虚拟余额不足，本次未扣款。' : 'Insufficient simulated funds. No charge.');
                return;
            }
            const amounts = [last.retail, last.cost, last.retail - last.cost].map((n) => '¥' + (n / 100).toFixed(2));
            setNotice(
                zh
                    ? `已模拟 · 客户扣款 ${amounts[0]}，运营扣款 ${amounts[1]}，利润 ${amounts[2]}`
                    : `Simulated · Retail ${amounts[0]} · Wholesale ${amounts[1]} · Profit ${amounts[2]}`,
            );
        } catch {
            setNotice(
                zh
                    ? '未能确认结果，请先核对模拟流水。'
                    : 'Result unconfirmed. Check simulated activity before retrying.',
            );
        } finally {
            submitting.current = false;
            setBusy(false);
        }
    }

    if (!session || !ledger)
        return (
            <section className="partner-panel mt-12 space-y-4 p-8">
                <h1>{zh ? '演示已结束或尚未开通' : 'Demo ended or unavailable'}</h1>
                <p>
                    {zh ? '此页不会自动展示真实客户或余额。' : 'Live customers and balances stay hidden on this page.'}
                </p>
                <a className="partner-action" href="/partner/dashboard">
                    {zh ? '返回代理后台' : 'Back to partner console'}
                </a>
            </section>
        );

    const paused = info.status === 'paused';
    const end = new Intl.DateTimeFormat(intlLocale(locale), {
        timeZone: BIZ_TZ_NAME,
        dateStyle: 'medium',
        timeStyle: 'short',
    }).format(session.expiresAt);
    return (
        <>
            <header className="sticky top-0 z-30 mb-4 flex flex-wrap items-center gap-3 border-b border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950 shadow-sm">
                <div className="mr-auto space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                        <FlaskConical size={18} aria-hidden />
                        <strong>{zh ? '演示模式' : 'Demo mode'}</strong>
                        <span>
                            {zh
                                ? '客户、调用和金额均为模拟，不发起模型请求。'
                                : 'All customers, calls and funds are simulated. No model requests.'}
                        </span>
                    </div>
                    <p className="text-xs">
                        {paused
                            ? zh
                                ? '自动模拟已暂停'
                                : 'Auto simulation paused'
                            : zh
                              ? '自动模拟中'
                              : 'Auto simulation on'}
                        {' · '}
                        {zh ? `北京时间 ${end} 到期` : `Expires ${end} (Beijing)`}
                    </p>
                </div>
                <form action={switchPartnerView.bind(null, 'live', session.seed)}>
                    <button className="partner-action">
                        <LogOut size={15} aria-hidden />
                        {zh ? '查看真实账目' : 'View live records'}
                    </button>
                </form>
                <p role="status" className="w-full text-xs font-medium empty:hidden">
                    {offline
                        ? zh
                            ? '连接异常，已冻结显示，正在重连。'
                            : 'Connection lost. Display frozen until reconnected.'
                        : notice}
                </p>
            </header>
            <PartnerDemoView
                key={session.seed}
                ledger={ledger}
                config={session.config}
                locale={locale}
                now={info.now}
                initialTab={initialTab}
                onSimulate={call}
                busy={busy || offline}
            />
        </>
    );
}
