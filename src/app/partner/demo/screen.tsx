'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { PartnerDemoView } from '@/components/partner/demo/PartnerDemoView';
import { simulateDemo } from '@/lib/partner/demo-simulation';
import type { DemoInfo, DemoTab } from '@/lib/partner/demo-types';
import type { Locale } from '@/lib/i18n';

const endpoint = '/api/partner/demo';
type Props = { initial: DemoInfo | null; locale: Locale; initialTab: DemoTab };

export function DemoScreen({ initial, locale, initialTab }: Props) {
    const zh = locale === 'zh';
    const [info, setInfo] = useState(initial);
    const [offline, setOffline] = useState(false);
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
            if (stopped || polling || document.hidden) return;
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

    if (!session || !ledger)
        return (
            <section className="partner-panel mt-12 space-y-4 p-8">
                <h1>{zh ? '演示已结束或尚未开通' : 'Demo ended or unavailable'}</h1>
                <p>
                    {zh ? '此页不会自动展示真实客户或余额。' : 'Live customers and balances stay hidden on this page.'}
                </p>
            </section>
        );

    return (
        <>
            {offline && (
                <p role="status" className="mb-4 text-sm text-portal-muted">
                    {zh ? '连接异常，数据已暂停更新，正在重连。' : 'Connection lost. Updates paused until reconnected.'}
                </p>
            )}
            <PartnerDemoView
                key={session.seed}
                ledger={ledger}
                config={session.config}
                locale={locale}
                now={info.now}
                initialTab={initialTab}
            />
        </>
    );
}
