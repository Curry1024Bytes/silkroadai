'use client';

import { useSearchParams } from 'next/navigation';
import { useState, useEffect, useCallback, Suspense } from 'react';
import PayPageLayout from '@/components/PayPageLayout';
import { BillingGroupLabel } from '@/components/admin/BillingGroupLabel';
import { PartnerDemoDialog, partnerDemoLabel } from '@/components/admin/PartnerDemoDialog';
import type { DemoStatus } from '@/lib/partner/demo-types';
import {
    PartnerOperatingBalanceDialog,
    type PendingOperatingBalanceAdjustment,
} from '@/components/admin/PartnerOperatingBalanceDialog';
import { PartnerModelPrices } from '@/components/partner/PartnerModelPrices';
import { resolveLocale, type Locale } from '@/lib/locale';

const PLATFORM_TENANT_ID = '00000000-0000-0000-0000-000000000001';
type PartnerWholesaleTier = 'A' | 'B';

interface Tenant {
    id: string;
    slug: string;
    brand_name: string;
    primary_domain: string | null;
    domains: string[];
    logo_url: string | null;
    primary_color: string | null;
    support_email: string | null;
    support_wechat: string | null;
    signup_enabled: boolean;
    toonflow_enabled: boolean;
    status: string;
    prepaid_balance_cny: string | number;
    partner_owner_id: string | null;
    partner_wholesale_tier?: PartnerWholesaleTier;
    partner_price_sync_pending?: boolean;
    demoStatus?: DemoStatus;
}

interface FormData {
    slug: string;
    brand_name: string;
    primary_domain: string;
    domains: string; // newline/comma separated in the textarea
    logo_url: string;
    primary_color: string;
    support_email: string;
    support_wechat: string;
    signup_enabled: boolean;
    toonflow_enabled: boolean;
    status: string;
}

const emptyForm: FormData = {
    slug: '',
    brand_name: '',
    primary_domain: '',
    domains: '',
    logo_url: '',
    primary_color: '#0E1A2A',
    support_email: '',
    support_wechat: '',
    signup_enabled: true,
    toonflow_enabled: true,
    status: 'active',
};

function getTexts(locale: Locale) {
    return locale === 'en'
        ? {
              sessionExpired: 'Your session has expired (superadmin only).',
              title: 'Tenants',
              subtitle: 'White-label tenants — brand / domains. Superadmin only.',
              refresh: 'Refresh',
              loading: 'Loading...',
              newTenant: '+ New Tenant',
              editTenant: 'Edit Tenant',
              none: 'No tenants',
              colBrand: 'Brand',
              colSlug: 'Slug',
              colDomains: 'Domains',
              colPartnerTier: 'Wholesale tier',
              colSignup: 'Signup',
              colStatus: 'Status',
              colActions: 'Actions',
              edit: 'Edit',
              partnerPrices: 'Partner prices',
              tierTemplates: 'Wholesale templates',
              editTierTemplate: 'Edit shared wholesale template',
              templateTierLabel: 'Template tier',
              templateImpact: 'Changes affect all partners assigned to this tier.',
              tierA: 'Tier A',
              tierB: 'Tier B',
              tierSaveFailed: 'Unable to update wholesale tier',
              tierPending: 'Wholesale price sync pending',
              partnerNotActivated: 'Tier A · not activated',
              operatingBalance: 'Operating balance',
              platform: 'platform',
              fieldSlug: 'Slug',
              fieldSlugHint: 'lowercase a-z 0-9 -, immutable after creation',
              fieldBrand: 'Brand name',
              fieldPrimaryDomain: 'Primary domain',
              fieldDomains: 'Domains (one per line)',
              fieldDomainsHint: 'Hosts that map to this tenant, e.g. partner.example.com',
              fieldColor: 'Primary color',
              fieldLogo: 'Logo URL',
              fieldSupportEmail: 'Support email',
              fieldSupportWechat: 'Support WeChat',
              fieldSignup: 'Self-serve signup enabled',
              fieldStudio: 'Comic Studio access',
              fieldStatus: 'Status',
              statusActive: 'active',
              statusSuspended: 'suspended',
              cancel: 'Cancel',
              save: 'Save',
              saving: 'Saving...',
              loadFailed: 'Failed to load tenants',
              saveFailed: 'Failed to save tenant',
          }
        : {
              sessionExpired: '登录已过期(仅超管可用)。',
              title: '租户管理',
              subtitle: '白标租户 —— 品牌 / 域名。仅超管可用。',
              refresh: '刷新',
              loading: '加载中...',
              newTenant: '+ 新建租户',
              editTenant: '编辑租户',
              none: '暂无租户',
              colBrand: '品牌',
              colSlug: 'Slug',
              colDomains: '域名',
              colPartnerTier: '拿货等级',
              colSignup: '注册',
              colStatus: '状态',
              colActions: '操作',
              edit: '编辑',
              partnerPrices: '代理定价',
              tierTemplates: '代理拿货价模板',
              editTierTemplate: '编辑共享拿货价模板',
              templateTierLabel: '模板等级',
              templateImpact: '修改将影响分配到该等级的所有代理。',
              tierA: 'A级',
              tierB: 'B级',
              tierSaveFailed: '等级更新失败',
              tierPending: '拿货价同步待重试',
              partnerNotActivated: 'A级 · 尚未开通',
              operatingBalance: '运营余额',
              platform: '平台主体',
              fieldSlug: 'Slug',
              fieldSlugHint: '小写字母/数字/连字符,创建后不可改',
              fieldBrand: '品牌名',
              fieldPrimaryDomain: '主域名',
              fieldDomains: '域名(每行一个)',
              fieldDomainsHint: '映射到该租户的 Host,如 partner.example.com',
              fieldColor: '品牌主色',
              fieldLogo: 'Logo URL',
              fieldSupportEmail: '客服邮箱',
              fieldSupportWechat: '客服微信',
              fieldSignup: '开放自助注册',
              fieldStudio: '漫剧创作服务授权',
              fieldStatus: '状态',
              statusActive: 'active',
              statusSuspended: 'suspended',
              cancel: '取消',
              save: '保存',
              saving: '保存中...',
              loadFailed: '加载租户失败',
              saveFailed: '保存租户失败',
          };
}

interface PartnerCustomer {
    id: string;
    email: string;
    group: string | null;
    group_description?: string | null;
    assigned: boolean;
}

interface AssignResult {
    user_id: string;
    email?: string;
    status: 'assigned' | 'already' | 'blocked' | 'error';
    problems: string[];
}

function parseDomains(raw: string): string[] {
    return raw
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
}

function TenantsContent() {
    const searchParams = useSearchParams();
    const theme = searchParams.get('theme') === 'dark' ? 'dark' : 'light';
    const uiMode = searchParams.get('ui_mode') || 'standalone';
    const locale = resolveLocale(searchParams.get('lang'));
    const isDark = theme === 'dark';
    const isEmbedded = uiMode === 'embedded';
    const t = getTexts(locale);

    const [tenants, setTenants] = useState<Tenant[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [modalOpen, setModalOpen] = useState(false);
    const [editing, setEditing] = useState<Tenant | null>(null);
    const [form, setForm] = useState<FormData>(emptyForm);
    const [saving, setSaving] = useState(false);
    const [balanceTenant, setBalanceTenant] = useState<Tenant | null>(null);
    const [demoTenant, setDemoTenant] = useState<Tenant | null>(null);
    const updateDemoStatus = useCallback((id: string, demoStatus: DemoStatus) => {
        setTenants((current) => current.map((tn) => (tn.id === id ? { ...tn, demoStatus } : tn)));
    }, []);
    const [pendingBalanceAdjustments, setPendingBalanceAdjustments] = useState<
        Record<string, PendingOperatingBalanceAdjustment | undefined>
    >({});

    // 代理定价弹窗
    const [priceTenant, setPriceTenant] = useState<Tenant | null>(null);
    const [priceModalOpen, setPriceModalOpen] = useState(false);
    const [templateModalOpen, setTemplateModalOpen] = useState(false);
    const [templateTier, setTemplateTier] = useState<PartnerWholesaleTier>('A');
    const [priceError, setPriceError] = useState('');
    const [partnerCustomers, setPartnerCustomers] = useState<PartnerCustomer[] | null>(null);
    const [customersLoading, setCustomersLoading] = useState(false);
    const [assigning, setAssigning] = useState(false);
    const [assignResults, setAssignResults] = useState<AssignResult[]>([]);
    const [tierUpdating, setTierUpdating] = useState<string | null>(null);
    const [tierErrors, setTierErrors] = useState<Record<string, string>>({});

    const fetchTenants = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            const res = await fetch('/api/admin/tenants');
            if (!res.ok) {
                setError(res.status === 401 ? t.sessionExpired : t.loadFailed);
                return;
            }
            const data = await res.json();
            setTenants(data.tenants ?? []);
        } catch {
            setError(t.loadFailed);
        } finally {
            setLoading(false);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        fetchTenants();
    }, [fetchTenants]);

    const openCreate = () => {
        setEditing(null);
        setForm(emptyForm);
        setModalOpen(true);
    };
    const openEdit = (tn: Tenant) => {
        setEditing(tn);
        setForm({
            slug: tn.slug,
            brand_name: tn.brand_name,
            primary_domain: tn.primary_domain ?? '',
            domains: (tn.domains ?? []).join('\n'),
            logo_url: tn.logo_url ?? '',
            primary_color: tn.primary_color ?? '#0E1A2A',
            support_email: tn.support_email ?? '',
            support_wechat: tn.support_wechat ?? '',
            signup_enabled: tn.signup_enabled,
            toonflow_enabled: tn.toonflow_enabled,
            status: tn.status,
        });
        setModalOpen(true);
    };

    const openPrices = (tn: Tenant) => {
        if (tn.id === PLATFORM_TENANT_ID) return;
        setPriceTenant(tn);
        setPriceError('');
        setPartnerCustomers(null);
        setAssignResults([]);
        setPriceModalOpen(true);
    };

    const openTierTemplates = () => {
        setTemplateTier('A');
        setTemplateModalOpen(true);
    };

    const savePartnerTier = async (tenant: Tenant, tier: PartnerWholesaleTier) => {
        if (tierUpdating || (tenant.partner_wholesale_tier ?? 'A') === tier) return;
        setTierUpdating(tenant.id);
        setTierErrors((current) => ({ ...current, [tenant.id]: '' }));
        try {
            const response = await fetch(`/api/admin/tenants/${tenant.id}/partner-wholesale-tier`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ tier }),
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
                if (data.partner_wholesale_tier === 'A' || data.partner_wholesale_tier === 'B') {
                    setTenants((current) =>
                        current.map((row) =>
                            row.id === tenant.id
                                ? {
                                      ...row,
                                      partner_wholesale_tier: data.partner_wholesale_tier,
                                      partner_price_sync_pending: Boolean(data.partner_price_sync_pending),
                                  }
                                : row,
                        ),
                    );
                    setPriceTenant((current) =>
                        current?.id === tenant.id
                            ? {
                                  ...current,
                                  partner_wholesale_tier: data.partner_wholesale_tier,
                                  partner_price_sync_pending: Boolean(data.partner_price_sync_pending),
                              }
                            : current,
                    );
                }
                throw new Error(data.message || data.error || t.tierSaveFailed);
            }
            setTenants((current) =>
                current.map((row) =>
                    row.id === tenant.id
                        ? {
                              ...row,
                              partner_wholesale_tier: data.partner_wholesale_tier ?? tier,
                              partner_price_sync_pending: Boolean(data.partner_price_sync_pending),
                          }
                        : row,
                ),
            );
            setPriceTenant((current) =>
                current?.id === tenant.id
                    ? {
                          ...current,
                          partner_wholesale_tier: data.partner_wholesale_tier ?? tier,
                          partner_price_sync_pending: Boolean(data.partner_price_sync_pending),
                      }
                    : current,
            );
        } catch (reason) {
            setTierErrors((current) => ({
                ...current,
                [tenant.id]: reason instanceof Error ? reason.message : t.tierSaveFailed,
            }));
        } finally {
            setTierUpdating(null);
        }
    };

    const loadPartnerCustomers = async () => {
        if (!priceTenant) return;
        setCustomersLoading(true);
        setPriceError('');
        try {
            const res = await fetch(`/api/admin/tenants/${priceTenant.id}/partner-customers`);
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                setPriceError(data.message || data.error || '加载客户失败');
                return;
            }
            setPartnerCustomers(data.customers ?? []);
        } catch {
            setPriceError('加载客户失败');
        } finally {
            setCustomersLoading(false);
        }
    };

    const assignPartnerCustomers = async () => {
        if (!priceTenant || !partnerCustomers) return;
        const ids = partnerCustomers.filter((c) => !c.assigned && c.group !== null).map((c) => c.id);
        if (!ids.length) return;
        setAssigning(true);
        setAssignResults([]);
        setPriceError('');
        const results: AssignResult[] = [];
        try {
            for (let i = 0; i < ids.length; i += 20) {
                const res = await fetch(`/api/admin/tenants/${priceTenant.id}/partner-customers`, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ user_ids: ids.slice(i, i + 20) }),
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) {
                    setPriceError(data.message || data.error || '归组失败');
                    break;
                }
                results.push(...(data.results ?? []));
            }
        } catch {
            setPriceError('归组失败');
        } finally {
            setAssignResults(results);
            setAssigning(false);
            await loadPartnerCustomers();
        }
    };

    const handleSave = async () => {
        if (!form.brand_name.trim()) return;
        if (!editing && !form.slug.trim()) return;
        setSaving(true);
        setError('');

        const body: Record<string, unknown> = {
            brand_name: form.brand_name.trim(),
            primary_domain: form.primary_domain.trim() || null,
            domains: parseDomains(form.domains),
            logo_url: form.logo_url.trim() || null,
            primary_color: form.primary_color.trim() || null,
            support_email: form.support_email.trim() || null,
            support_wechat: form.support_wechat.trim() || null,
            signup_enabled: form.signup_enabled,
            toonflow_enabled: form.toonflow_enabled,
            status: form.status,
        };
        if (!editing) body.slug = form.slug.trim();

        try {
            const url = editing ? `/api/admin/tenants/${editing.id}` : '/api/admin/tenants';
            const res = await fetch(url, {
                method: editing ? 'PUT' : 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                setError(data.error || t.saveFailed);
                return;
            }
            setModalOpen(false);
            fetchTenants();
        } catch {
            setError(t.saveFailed);
        } finally {
            setSaving(false);
        }
    };

    const btnBase = [
        'inline-flex items-center rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
        isDark
            ? 'border-slate-600 text-slate-200 hover:bg-slate-800'
            : 'border-slate-300 text-slate-700 hover:bg-slate-100',
    ].join(' ');
    const inputCls = [
        'w-full rounded-lg border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500/50',
        isDark ? 'border-slate-600 bg-slate-700 text-slate-100' : 'border-slate-300 bg-white text-slate-900',
    ].join(' ');
    const readonlyCls = [
        'w-full rounded-lg border px-3 py-2 text-sm cursor-not-allowed',
        isDark ? 'border-slate-700 bg-slate-800 text-slate-400' : 'border-slate-200 bg-slate-100 text-slate-500',
    ].join(' ');
    const labelCls = ['block text-sm font-medium mb-1', isDark ? 'text-slate-300' : 'text-slate-700'].join(' ');

    return (
        <PayPageLayout
            isDark={isDark}
            isEmbedded={isEmbedded}
            maxWidth="full"
            title={t.title}
            subtitle={t.subtitle}
            locale={locale}
            actions={
                <button type="button" onClick={fetchTenants} className={btnBase}>
                    {t.refresh}
                </button>
            }
        >
            {error && (
                <div
                    className={`mb-4 rounded-lg border p-3 text-sm ${isDark ? 'border-red-800 bg-red-950/50 text-red-400' : 'border-red-200 bg-red-50 text-red-600'}`}
                >
                    {error}
                    <button onClick={() => setError('')} className="ml-2 opacity-60 hover:opacity-100">
                        ✕
                    </button>
                </div>
            )}

            <div className="mb-4 flex justify-end gap-2">
                <button type="button" onClick={openTierTemplates} className={btnBase}>
                    {t.tierTemplates}
                </button>
                <button
                    type="button"
                    onClick={openCreate}
                    className="inline-flex items-center rounded-lg border border-emerald-500 bg-emerald-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-600"
                >
                    {t.newTenant}
                </button>
            </div>

            <div
                className={[
                    'overflow-x-auto rounded-xl border',
                    isDark ? 'border-slate-700 bg-slate-800/70' : 'border-slate-200 bg-white shadow-sm',
                ].join(' ')}
            >
                {loading ? (
                    <div className={`py-12 text-center ${isDark ? 'text-slate-400' : 'text-gray-500'}`}>
                        {t.loading}
                    </div>
                ) : tenants.length === 0 ? (
                    <div className={`py-12 text-center ${isDark ? 'text-slate-400' : 'text-gray-500'}`}>{t.none}</div>
                ) : (
                    <table className="w-full text-sm">
                        <thead>
                            <tr
                                className={
                                    isDark
                                        ? 'border-b border-slate-700 text-slate-400'
                                        : 'border-b border-slate-200 text-slate-500'
                                }
                            >
                                <th className="px-4 py-3 text-left font-medium">{t.colBrand}</th>
                                <th className="px-4 py-3 text-left font-medium">{t.colSlug}</th>
                                <th className="px-4 py-3 text-left font-medium">{t.colDomains}</th>
                                <th className="px-4 py-3 text-center font-medium">{t.colPartnerTier}</th>
                                <th className="px-4 py-3 text-center font-medium">{t.colSignup}</th>
                                <th className="px-4 py-3 text-center font-medium">{t.colStatus}</th>
                                <th className="px-4 py-3 text-right font-medium">{t.colActions}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {tenants.map((tn) => {
                                const isPlatform = tn.id === PLATFORM_TENANT_ID;
                                return (
                                    <tr
                                        key={tn.id}
                                        className={[
                                            'border-b',
                                            isDark ? 'border-slate-700/50' : 'border-slate-100',
                                        ].join(' ')}
                                    >
                                        <td
                                            className={`px-4 py-3 font-medium ${isDark ? 'text-slate-100' : 'text-slate-900'}`}
                                        >
                                            <span className="inline-flex items-center gap-2">
                                                <span
                                                    className="inline-block h-3 w-3 rounded-full border"
                                                    style={{ background: tn.primary_color ?? '#0E1A2A' }}
                                                />
                                                {tn.brand_name}
                                                {isPlatform && (
                                                    <span
                                                        className={`text-[10px] ${isDark ? 'text-slate-500' : 'text-slate-400'}`}
                                                    >
                                                        ({t.platform})
                                                    </span>
                                                )}
                                            </span>
                                        </td>
                                        <td
                                            className={`px-4 py-3 font-mono text-xs ${isDark ? 'text-slate-400' : 'text-slate-500'}`}
                                        >
                                            {tn.slug}
                                        </td>
                                        <td
                                            className={`px-4 py-3 font-mono text-xs ${isDark ? 'text-slate-400' : 'text-slate-500'}`}
                                        >
                                            {(tn.domains ?? []).join(', ') || '—'}
                                        </td>
                                        <td className="px-4 py-3 text-center">
                                            {!isPlatform && tn.partner_owner_id ? (
                                                <div className="flex flex-col items-center gap-1">
                                                    <select
                                                        aria-label={`${tn.brand_name} ${t.colPartnerTier}`}
                                                        value={tn.partner_wholesale_tier ?? 'A'}
                                                        disabled={
                                                            tierUpdating !== null ||
                                                            tn.partner_price_sync_pending === true
                                                        }
                                                        onChange={(event) =>
                                                            void savePartnerTier(
                                                                tn,
                                                                event.target.value as PartnerWholesaleTier,
                                                            )
                                                        }
                                                        className={`rounded-md border px-2 py-1 text-xs ${isDark ? 'border-slate-600 bg-slate-700 text-slate-100' : 'border-slate-300 bg-white text-slate-800'} disabled:opacity-60`}
                                                    >
                                                        <option value="A">{t.tierA}</option>
                                                        <option value="B">{t.tierB}</option>
                                                    </select>
                                                    {tn.partner_price_sync_pending && (
                                                        <span className="text-[10px] text-amber-500">
                                                            {t.tierPending}
                                                        </span>
                                                    )}
                                                    {tierErrors[tn.id] && (
                                                        <span
                                                            role="alert"
                                                            className="max-w-40 text-[10px] text-red-500"
                                                        >
                                                            {tierErrors[tn.id]}
                                                        </span>
                                                    )}
                                                </div>
                                            ) : !isPlatform ? (
                                                <span className="text-xs opacity-70">{t.partnerNotActivated}</span>
                                            ) : null}
                                        </td>
                                        <td className="px-4 py-3 text-center">{tn.signup_enabled ? '✓' : '✕'}</td>
                                        <td
                                            className={`px-4 py-3 text-center ${tn.status === 'active' ? 'text-emerald-500' : 'text-amber-500'}`}
                                        >
                                            {tn.status}
                                        </td>
                                        <td className="px-4 py-3 text-right">
                                            <button
                                                type="button"
                                                onClick={() => openEdit(tn)}
                                                className={
                                                    isDark
                                                        ? 'text-indigo-400 hover:underline'
                                                        : 'text-indigo-600 hover:underline'
                                                }
                                            >
                                                {t.edit}
                                            </button>
                                            {!isPlatform && (
                                                <button
                                                    type="button"
                                                    onClick={() => openPrices(tn)}
                                                    className={[
                                                        'ml-3',
                                                        isDark
                                                            ? 'text-amber-400 hover:underline'
                                                            : 'text-amber-600 hover:underline',
                                                    ].join(' ')}
                                                >
                                                    {t.partnerPrices}
                                                </button>
                                            )}
                                            {!isPlatform && tn.partner_owner_id && (
                                                <button
                                                    type="button"
                                                    onClick={() => setBalanceTenant(tn)}
                                                    className={`ml-3 hover:underline ${isDark ? 'text-emerald-400' : 'text-emerald-700'}`}
                                                >
                                                    {t.operatingBalance}
                                                </button>
                                            )}
                                            {!isPlatform && tn.partner_owner_id && (
                                                <button
                                                    type="button"
                                                    aria-haspopup="dialog"
                                                    onClick={() => setDemoTenant(tn)}
                                                    className={`ml-3 inline-flex min-h-8 items-center whitespace-nowrap rounded-md px-2 text-xs font-medium hover:underline ${isDark ? 'bg-sky-950 text-sky-200' : 'bg-sky-50 text-sky-800'}`}
                                                >
                                                    {partnerDemoLabel(locale, tn.demoStatus ?? 'off')}
                                                </button>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
            </div>

            {demoTenant && (
                <PartnerDemoDialog
                    key={demoTenant.id}
                    tenantId={demoTenant.id}
                    brandName={demoTenant.brand_name}
                    active={demoTenant.status === 'active'}
                    locale={locale}
                    isDark={isDark}
                    onStatus={updateDemoStatus}
                    onClose={() => setDemoTenant(null)}
                />
            )}

            {balanceTenant && (
                <PartnerOperatingBalanceDialog
                    key={balanceTenant.id}
                    tenantId={balanceTenant.id}
                    brandName={balanceTenant.brand_name}
                    locale={locale}
                    isDark={isDark}
                    pendingAdjustment={pendingBalanceAdjustments[balanceTenant.id]}
                    onPendingAdjustment={(adjustment) =>
                        setPendingBalanceAdjustments((pending) => ({ ...pending, [balanceTenant.id]: adjustment }))
                    }
                    onClose={() => setBalanceTenant(null)}
                />
            )}

            {modalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
                    <div
                        className={[
                            'relative w-full max-w-lg overflow-y-auto rounded-2xl border p-6 shadow-2xl',
                            isDark ? 'border-slate-700 bg-slate-800' : 'border-slate-200 bg-white',
                        ].join(' ')}
                        style={{ maxHeight: '90vh' }}
                    >
                        <h2 className={`mb-5 text-lg font-semibold ${isDark ? 'text-slate-100' : 'text-slate-900'}`}>
                            {editing ? t.editTenant : t.newTenant}
                        </h2>
                        <div className="space-y-4">
                            <div>
                                <label className={labelCls}>{t.fieldSlug}</label>
                                <input
                                    type="text"
                                    value={form.slug}
                                    onChange={(e) => setForm({ ...form, slug: e.target.value })}
                                    className={editing ? readonlyCls : [inputCls, 'font-mono'].join(' ')}
                                    readOnly={!!editing}
                                    placeholder="partner-acme"
                                />
                                {!editing && (
                                    <p className={`mt-1 text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                        {t.fieldSlugHint}
                                    </p>
                                )}
                            </div>
                            <div>
                                <label className={labelCls}>{t.fieldBrand}</label>
                                <input
                                    type="text"
                                    value={form.brand_name}
                                    onChange={(e) => setForm({ ...form, brand_name: e.target.value })}
                                    className={inputCls}
                                />
                            </div>
                            <div>
                                <label className={labelCls}>{t.fieldPrimaryDomain}</label>
                                <input
                                    type="text"
                                    value={form.primary_domain}
                                    onChange={(e) => setForm({ ...form, primary_domain: e.target.value })}
                                    className={[inputCls, 'font-mono'].join(' ')}
                                    placeholder="partner.example.com"
                                />
                            </div>
                            <div>
                                <label className={labelCls}>{t.fieldDomains}</label>
                                <textarea
                                    value={form.domains}
                                    onChange={(e) => setForm({ ...form, domains: e.target.value })}
                                    rows={3}
                                    className={[inputCls, 'font-mono text-xs'].join(' ')}
                                    spellCheck={false}
                                    placeholder={'partner.example.com\nwww.partner.example.com'}
                                />
                                <p className={`mt-1 text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                    {t.fieldDomainsHint}
                                </p>
                            </div>
                            <div className="flex gap-3">
                                <div className="flex-1">
                                    <label className={labelCls}>{t.fieldColor}</label>
                                    <input
                                        type="text"
                                        value={form.primary_color}
                                        onChange={(e) => setForm({ ...form, primary_color: e.target.value })}
                                        className={[inputCls, 'font-mono'].join(' ')}
                                        placeholder="#0E1A2A"
                                    />
                                </div>
                                <div className="flex-1">
                                    <label className={labelCls}>{t.fieldStatus}</label>
                                    <select
                                        value={form.status}
                                        onChange={(e) => setForm({ ...form, status: e.target.value })}
                                        className={inputCls}
                                    >
                                        <option value="active">{t.statusActive}</option>
                                        <option value="suspended">{t.statusSuspended}</option>
                                    </select>
                                </div>
                            </div>
                            <div>
                                <label className={labelCls}>{t.fieldLogo}</label>
                                <input
                                    type="text"
                                    value={form.logo_url}
                                    onChange={(e) => setForm({ ...form, logo_url: e.target.value })}
                                    className={inputCls}
                                    placeholder="https://..."
                                />
                            </div>
                            <div className="flex gap-3">
                                <div className="flex-1">
                                    <label className={labelCls}>{t.fieldSupportEmail}</label>
                                    <input
                                        type="text"
                                        value={form.support_email}
                                        onChange={(e) => setForm({ ...form, support_email: e.target.value })}
                                        className={inputCls}
                                    />
                                </div>
                                <div className="flex-1">
                                    <label className={labelCls}>{t.fieldSupportWechat}</label>
                                    <input
                                        type="text"
                                        value={form.support_wechat}
                                        onChange={(e) => setForm({ ...form, support_wechat: e.target.value })}
                                        className={inputCls}
                                    />
                                </div>
                            </div>
                            <div className="flex items-center gap-3">
                                <button
                                    type="button"
                                    onClick={() => setForm({ ...form, signup_enabled: !form.signup_enabled })}
                                    className={[
                                        'relative inline-flex h-6 w-11 items-center rounded-full transition-colors',
                                        form.signup_enabled
                                            ? 'bg-emerald-500'
                                            : isDark
                                              ? 'bg-slate-600'
                                              : 'bg-slate-300',
                                    ].join(' ')}
                                    aria-pressed={form.signup_enabled}
                                >
                                    <span
                                        className={[
                                            'inline-block h-4 w-4 rounded-full bg-white transition-transform',
                                            form.signup_enabled ? 'translate-x-6' : 'translate-x-1',
                                        ].join(' ')}
                                    />
                                </button>
                                <span className={`text-sm ${isDark ? 'text-slate-300' : 'text-slate-700'}`}>
                                    {t.fieldSignup}
                                </span>
                            </div>
                            {editing?.id !== PLATFORM_TENANT_ID && (
                                <label
                                    className={`flex items-center gap-2 text-sm ${isDark ? 'text-slate-300' : 'text-slate-700'}`}
                                >
                                    <input
                                        type="checkbox"
                                        checked={form.toonflow_enabled}
                                        onChange={(e) => setForm({ ...form, toonflow_enabled: e.target.checked })}
                                    />
                                    {t.fieldStudio}
                                </label>
                            )}
                        </div>
                        <div className="mt-6 flex justify-end gap-3">
                            <button
                                type="button"
                                onClick={() => setModalOpen(false)}
                                className={[
                                    'rounded-lg px-4 py-2 text-sm font-medium',
                                    isDark ? 'text-slate-400 hover:bg-slate-700' : 'text-slate-600 hover:bg-slate-100',
                                ].join(' ')}
                            >
                                {t.cancel}
                            </button>
                            <button
                                type="button"
                                onClick={handleSave}
                                disabled={saving || !form.brand_name.trim() || (!editing && !form.slug.trim())}
                                className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-600 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                                {saving ? t.saving : t.save}
                            </button>
                        </div>
                    </div>
                </div>
            )}
            {priceModalOpen && priceTenant && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
                    <div
                        className={[
                            'relative w-full max-w-6xl overflow-y-auto rounded-2xl border p-6 shadow-2xl',
                            isDark ? 'border-slate-700 bg-slate-800' : 'border-slate-200 bg-white',
                        ].join(' ')}
                        style={{ maxHeight: '90vh' }}
                    >
                        <h2 className={`mb-1 text-lg font-semibold ${isDark ? 'text-slate-100' : 'text-slate-900'}`}>
                            {t.partnerPrices}
                        </h2>
                        <p className={`mb-4 text-sm ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                            {priceTenant.brand_name}
                        </p>
                        <PartnerModelPrices
                            key={priceTenant.id}
                            endpoint={`/api/admin/tenants/${priceTenant.id}/partner-model-prices`}
                            side="wholesale"
                            locale={locale}
                            dark={isDark}
                            allowWholesalePriceEdit={false}
                        />
                        {priceError && (
                            <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">
                                {priceError}
                            </p>
                        )}
                        <div
                            className={`mt-4 rounded-xl border p-4 ${isDark ? 'border-slate-700' : 'border-slate-200'}`}
                        >
                            <div className="flex items-center justify-between">
                                <h3 className={`text-sm font-semibold ${isDark ? 'text-slate-200' : 'text-slate-800'}`}>
                                    存量客户归组
                                </h3>
                                <div className="flex gap-2">
                                    <button
                                        type="button"
                                        onClick={loadPartnerCustomers}
                                        disabled={customersLoading || assigning}
                                        className={[
                                            'rounded-lg px-3 py-1 text-xs font-medium disabled:opacity-50',
                                            isDark
                                                ? 'text-slate-300 hover:bg-slate-700'
                                                : 'text-slate-600 hover:bg-slate-100',
                                        ].join(' ')}
                                    >
                                        {customersLoading ? '检查中…' : '检查客户'}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={assignPartnerCustomers}
                                        disabled={
                                            assigning || !partnerCustomers?.some((c) => !c.assigned && c.group !== null)
                                        }
                                        className="rounded-lg bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                                    >
                                        {assigning ? '归组中…' : '全部归入代理分组'}
                                    </button>
                                </div>
                            </div>
                            <p className={`mt-1 text-[11px] ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                新客户注册时自动归组；这里只处理开通代理定价之前就存在的客户。Key
                                未固定分组、原分组有专属倍率等情况会被跳过并列出原因。
                            </p>
                            {partnerCustomers && (
                                <ul
                                    className={`mt-2 max-h-48 space-y-1 overflow-y-auto text-xs ${isDark ? 'text-slate-300' : 'text-slate-700'}`}
                                >
                                    {partnerCustomers.length === 0 && <li>该代理还没有已开户的客户。</li>}
                                    {partnerCustomers.map((c) => {
                                        const result = assignResults.find((r) => r.user_id === c.id);
                                        return (
                                            <li key={c.id}>
                                                <span className="font-mono">{c.email}</span>
                                                {c.group === null ? (
                                                    <span className="ml-2">查询 new-api 失败</span>
                                                ) : (
                                                    <BillingGroupLabel
                                                        name={c.group || '（空）'}
                                                        description={c.group_description}
                                                        className="ml-2 inline-block align-top"
                                                    />
                                                )}
                                                {c.assigned && <span className="ml-2">✓ 已归组</span>}
                                                {result && result.problems.length > 0 && (
                                                    <span className="ml-2 text-red-500">
                                                        {result.problems.join('；')}
                                                    </span>
                                                )}
                                            </li>
                                        );
                                    })}
                                </ul>
                            )}
                        </div>

                        <div className="mt-4 flex justify-end">
                            <button
                                type="button"
                                onClick={() => setPriceModalOpen(false)}
                                className={[
                                    'rounded-lg px-4 py-2 text-sm font-medium',
                                    isDark ? 'text-slate-400 hover:bg-slate-700' : 'text-slate-600 hover:bg-slate-100',
                                ].join(' ')}
                            >
                                关闭
                            </button>
                        </div>
                    </div>
                </div>
            )}
            {templateModalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-3 backdrop-blur-sm sm:p-6">
                    <div
                        className={[
                            'relative flex max-h-[92dvh] w-full max-w-7xl flex-col overflow-hidden rounded-2xl border shadow-2xl',
                            isDark ? 'border-slate-700 bg-slate-800' : 'border-slate-200 bg-white',
                        ].join(' ')}
                    >
                        <div
                            className={`flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-5 py-4 ${isDark ? 'border-slate-700' : 'border-slate-200'}`}
                        >
                            <div>
                                <h2 className={`text-lg font-semibold ${isDark ? 'text-slate-100' : 'text-slate-900'}`}>
                                    {t.editTierTemplate}
                                </h2>
                                <p className={`mt-1 text-sm ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                                    {t.templateImpact}
                                </p>
                            </div>
                            <label className="flex shrink-0 items-center gap-2 whitespace-nowrap text-sm">
                                <span className={isDark ? 'text-slate-300' : 'text-slate-600'}>
                                    {t.templateTierLabel}
                                </span>
                                <select
                                    value={templateTier}
                                    onChange={(event) => setTemplateTier(event.target.value as PartnerWholesaleTier)}
                                    className={`${inputCls} min-w-28`}
                                >
                                    <option value="A">{t.tierA}</option>
                                    <option value="B">{t.tierB}</option>
                                </select>
                            </label>
                        </div>
                        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
                            <PartnerModelPrices
                                key={templateTier}
                                endpoint={`/api/admin/partner-wholesale-templates/${templateTier}`}
                                side="wholesale"
                                locale={locale}
                                dark={isDark}
                                allowOwnerPriceEdit={false}
                            />
                        </div>
                        <div
                            className={`flex shrink-0 justify-end border-t px-5 py-3 ${isDark ? 'border-slate-700' : 'border-slate-200'}`}
                        >
                            <button
                                type="button"
                                onClick={() => setTemplateModalOpen(false)}
                                className={[
                                    'min-h-10 rounded-lg px-4 py-2 text-sm font-medium transition-colors',
                                    isDark ? 'text-slate-300 hover:bg-slate-700' : 'text-slate-600 hover:bg-slate-100',
                                ].join(' ')}
                            >
                                {t.cancel}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </PayPageLayout>
    );
}

function Fallback() {
    const searchParams = useSearchParams();
    const locale = resolveLocale(searchParams.get('lang'));
    return (
        <div className="flex min-h-screen items-center justify-center">
            <div className="text-slate-500">{locale === 'en' ? 'Loading...' : '加载中...'}</div>
        </div>
    );
}

export default function TenantsPage() {
    return (
        <Suspense fallback={<Fallback />}>
            <TenantsContent />
        </Suspense>
    );
}
