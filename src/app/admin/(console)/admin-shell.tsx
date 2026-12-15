'use client';

import { useSearchParams, usePathname } from 'next/navigation';
import { Check, ChevronDown, Menu, X } from 'lucide-react';
import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { resolveLocale } from '@/lib/locale';

interface NavItem {
    path: string;
    label: { zh: string; en: string };
}

interface NavGroup {
    id: string;
    label: NavItem['label'];
    items: NavItem[];
}

// Tenant admins have three direct links. Only superadmins receive platform groups.
const dashboard = { path: '/admin', label: { zh: '数据概览', en: 'Dashboard' } };
const orders = { path: '/admin/orders', label: { zh: '订单管理', en: 'Orders' } };
const customers = { path: '/admin/customers', label: { zh: '客户管理', en: 'Customers' } };
const platformGroups: NavGroup[] = [
    {
        id: 'sales',
        label: { zh: '交易与客户', en: 'Sales & Customers' },
        items: [orders, customers, { path: '/admin/payment-config', label: { zh: '支付配置', en: 'Payment Config' } }],
    },
    {
        id: 'models',
        label: { zh: '模型与渠道', en: 'Models & Channels' },
        items: [
            { path: '/admin/models', label: { zh: '模型管理', en: 'Models' } },
            { path: '/admin/channel-groups', label: { zh: '渠道分组', en: 'Channel Groups' } },
            { path: '/admin/model-quality', label: { zh: '质量检测', en: 'Quality Checks' } },
        ],
    },
    {
        id: 'prices',
        label: { zh: '价格与毛利', en: 'Pricing & Margin' },
        items: [
            { path: '/admin/price-library', label: { zh: '官方价格库', en: 'Official Prices' } },
            { path: '/admin/pricing', label: { zh: '定价', en: 'Pricing' } },
            { path: '/admin/margin-report', label: { zh: '模型毛利', en: 'Model Margin' } },
        ],
    },
    {
        id: 'partners',
        label: { zh: '租户与代理', en: 'Tenants & Partners' },
        items: [
            { path: '/admin/tenants', label: { zh: '租户管理', en: 'Tenants' } },
            { path: '/admin/partner-programs', label: { zh: '代理模式', en: 'Partner Programs' } },
            { path: '/admin/partner-withdrawals', label: { zh: '代理提现', en: 'Partner Withdrawals' } },
        ],
    },
    {
        id: 'operations',
        label: { zh: '平台运营', en: 'Operations' },
        items: [
            { path: '/admin/creative-studio', label: { zh: '创作台管理', en: 'Creative Studio' } },
            { path: '/admin/announcements', label: { zh: '公告管理', en: 'Announcements' } },
            { path: '/admin/request-logs', label: { zh: '请求日志', en: 'Request Logs' } },
        ],
    },
];

function AdminShellInner({
    adminEmail,
    adminRole,
    children,
}: {
    adminEmail: string;
    adminRole: string;
    children: ReactNode;
}) {
    const searchParams = useSearchParams();
    const pathname = usePathname();
    const theme = searchParams.get('theme') || 'light';
    const uiMode = searchParams.get('ui_mode') || 'standalone';
    const locale = resolveLocale(searchParams.get('lang'));
    const isDark = theme === 'dark';
    const [loggingOut, setLoggingOut] = useState(false);

    // P1: token 不再走 URL —— 鉴权改为 cookie session(layout 服务端守门 +
    // /api/admin/* 认 cookie role)。buildUrl 只保留 theme / ui_mode / lang 透传。
    const buildUrl = (path: string) => {
        const params = new URLSearchParams();
        params.set('theme', theme);
        params.set('ui_mode', uiMode);
        if (locale !== 'zh') params.set('lang', locale);
        return `${path}?${params.toString()}`;
    };

    const directLinks = adminRole === 'superadmin' ? [dashboard] : [dashboard, orders, customers];
    const groups = adminRole === 'superadmin' ? platformGroups : [];
    const isActive = ({ path }: NavItem) =>
        path === '/admin'
            ? pathname === '/admin' || pathname === '/admin/dashboard'
            : pathname === path || pathname.startsWith(`${path}/`);
    const activeGroup = groups.find((group) => group.items.some(isActive));
    const current = directLinks.find(isActive) ?? activeGroup?.items.find(isActive);
    const [expanded, setExpanded] = useState<string | null>(null);
    const navigation = useRef<HTMLDivElement>(null);
    const navLabel = locale === 'en' ? 'Admin navigation' : '后台导航';

    useEffect(() => {
        if (!expanded) return;
        function closeOutside(event: Event) {
            if (event.target instanceof Node && !navigation.current?.contains(event.target)) setExpanded(null);
        }
        function escape(event: KeyboardEvent) {
            if (event.key !== 'Escape') return;
            navigation.current?.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')?.focus();
            setExpanded(null);
        }
        const desktop = window.matchMedia('(min-width: 64rem)');
        const collapse = () => setExpanded(null);
        desktop.addEventListener('change', collapse);
        document.addEventListener('pointerdown', closeOutside);
        document.addEventListener('focusin', closeOutside);
        document.addEventListener('keydown', escape);
        return () => {
            desktop.removeEventListener('change', collapse);
            document.removeEventListener('pointerdown', closeOutside);
            document.removeEventListener('focusin', closeOutside);
            document.removeEventListener('keydown', escape);
        };
    }, [expanded]);

    const selectedLink = isDark ? 'bg-indigo-500/20 text-indigo-200' : 'bg-indigo-50 text-indigo-700';
    const selectedTab = isDark
        ? 'bg-indigo-500/30 text-indigo-100 ring-1 ring-indigo-300/35'
        : 'bg-white text-slate-900 shadow-sm ring-1 ring-slate-300';
    const idle = isDark
        ? 'text-slate-300 hover:bg-slate-700 hover:text-white'
        : 'text-slate-600 hover:bg-slate-200/70 hover:text-slate-900';
    const itemStyle = (active: boolean, nested = false) =>
        [
            'flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg px-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-1 motion-safe:transition-colors',
            isDark ? 'focus-visible:outline-indigo-300' : 'focus-visible:outline-indigo-600',
            active ? (nested ? selectedLink : selectedTab) : idle,
        ].join(' ');
    const panel = isDark ? 'border-slate-700 bg-slate-900' : 'border-slate-200 bg-white';

    function renderLink(item: NavItem, nested = false) {
        const active = isActive(item);
        return (
            <a
                key={item.path}
                href={buildUrl(item.path)}
                aria-current={active ? 'page' : undefined}
                className={`${itemStyle(active, nested)} ${!groups.length ? 'max-sm:px-2 max-sm:text-xs' : ''}`}
                onClick={() => setExpanded(null)}
            >
                {item.label[locale]}
                {nested && active && <Check aria-hidden="true" className="ml-auto hidden size-4 shrink-0 sm:block" />}
            </a>
        );
    }

    async function handleLogout() {
        if (loggingOut) return;
        setLoggingOut(true);
        try {
            await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
        } catch {
            // Bounce out regardless of network outcome — cookie may linger but
            // the server rejects it anyway. Mirrors the customer LogoutButton.
        }
        window.location.href = '/admin/login';
    }

    return (
        <div data-theme={theme} className={['min-h-screen', isDark ? 'bg-slate-950' : 'bg-slate-100'].join(' ')}>
            <div className="px-2 pt-2 sm:px-3 sm:pt-3">
                <nav
                    aria-label={navLabel}
                    className={[
                        'relative mb-1 flex items-center gap-1 rounded-xl border p-1 text-sm font-medium',
                        isDark ? 'border-slate-700 bg-slate-800/70' : 'border-slate-200 bg-slate-100/90',
                    ].join(' ')}
                >
                    <div ref={navigation} className="min-w-0">
                        {groups.length > 0 && (
                            <button
                                type="button"
                                aria-expanded={expanded === 'mobile'}
                                aria-controls="admin-links"
                                aria-label={current ? `${navLabel} · ${current.label[locale]}` : navLabel}
                                className={`${itemStyle(false)} max-w-full lg:hidden`}
                                onClick={() => setExpanded(expanded === 'mobile' ? null : 'mobile')}
                            >
                                {expanded === 'mobile' ? (
                                    <X aria-hidden="true" className="size-5 shrink-0" />
                                ) : (
                                    <Menu aria-hidden="true" className="size-5 shrink-0" />
                                )}
                                <span className="truncate">{current?.label[locale] ?? navLabel}</span>
                            </button>
                        )}
                        <div
                            id="admin-links"
                            className={[
                                'lg:flex lg:items-center lg:gap-1',
                                !groups.length
                                    ? 'flex flex-wrap items-center'
                                    : expanded === 'mobile'
                                      ? `absolute inset-x-0 top-full z-40 mt-2 grid max-h-[calc(100dvh-6rem)] gap-2 overflow-y-auto overscroll-contain rounded-xl border p-2 shadow-lg ${panel}`
                                      : 'hidden',
                            ].join(' ')}
                        >
                            {directLinks.map((item) => renderLink(item))}
                            {groups.map((group) => {
                                const open = expanded === group.id;
                                return (
                                    <div key={group.id} className="lg:relative">
                                        <button
                                            type="button"
                                            aria-expanded={open}
                                            aria-controls={`admin-${group.id}`}
                                            data-active={group === activeGroup || undefined}
                                            className={`${itemStyle(group === activeGroup)} hidden whitespace-nowrap lg:flex`}
                                            onFocus={() => {
                                                if (!open) setExpanded(null);
                                            }}
                                            onClick={() => setExpanded(open ? null : group.id)}
                                        >
                                            {group.label[locale]}
                                            <ChevronDown
                                                aria-hidden="true"
                                                className={`size-4 motion-safe:transition-transform ${open ? 'rotate-180' : ''}`}
                                            />
                                        </button>
                                        <div
                                            className={`border-t px-2 pt-3 pb-1 text-xs font-semibold sm:px-3 lg:hidden ${isDark ? 'border-slate-700 text-slate-400' : 'border-slate-200 text-slate-500'}`}
                                        >
                                            {group.label[locale]}
                                        </div>
                                        <div
                                            id={`admin-${group.id}`}
                                            className={[
                                                locale === 'zh'
                                                    ? 'grid-cols-[repeat(auto-fit,minmax(min(100%,5.5rem),1fr))] max-sm:[&>a]:px-2'
                                                    : 'grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))]',
                                                'grid gap-1 sm:grid-cols-3 lg:absolute lg:top-full lg:z-40 lg:mt-2 lg:w-56 lg:grid-cols-1 lg:rounded-xl lg:border lg:p-1.5 lg:shadow-lg',
                                                group === groups.at(-1) ? 'lg:right-0' : 'lg:left-0',
                                                open ? 'lg:grid' : 'lg:hidden',
                                                panel,
                                            ].join(' ')}
                                        >
                                            {group.items.map((item) => renderLink(item, true))}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                    <div className="ml-auto flex items-center gap-2 pr-1">
                        <span
                            className={[
                                'hidden max-w-[180px] truncate text-xs sm:inline lg:hidden xl:inline',
                                isDark ? 'text-slate-400' : 'text-slate-500',
                            ].join(' ')}
                            title={adminEmail}
                        >
                            {adminEmail}
                        </span>
                        <button
                            type="button"
                            onClick={handleLogout}
                            disabled={loggingOut}
                            className={`${itemStyle(false)} whitespace-nowrap disabled:opacity-60 max-sm:px-2 max-sm:text-xs`}
                        >
                            {loggingOut
                                ? locale === 'en'
                                    ? 'Signing out…'
                                    : '退出中…'
                                : locale === 'en'
                                  ? 'Sign out'
                                  : '退出'}
                        </button>
                    </div>
                </nav>
            </div>
            {children}
        </div>
    );
}

/**
 * Admin console chrome (client). Extracted from the old `/admin/layout.tsx`
 * client component so the route-group layout can be a server-side auth gate.
 * Keeps theme / ui_mode / lang in the URL (token dropped — auth is cookie
 * session now) and adds an identity + logout strip.
 */
export function AdminShell({
    adminEmail,
    adminRole,
    children,
}: {
    adminEmail: string;
    adminRole: string;
    children: ReactNode;
}) {
    return (
        <Suspense>
            <AdminShellInner adminEmail={adminEmail} adminRole={adminRole}>
                {children}
            </AdminShellInner>
        </Suspense>
    );
}
