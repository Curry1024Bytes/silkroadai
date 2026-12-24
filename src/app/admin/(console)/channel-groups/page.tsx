'use client';

import { EmptyGroupDialog } from '@/components/admin/EmptyGroupDialog';
import { useSearchParams } from 'next/navigation';
import { useState, useEffect, useCallback, useMemo, Suspense } from 'react';
import { Search } from 'lucide-react';
import PayPageLayout from '@/components/PayPageLayout';
import { BillingGroupLabel } from '@/components/admin/BillingGroupLabel';
import { resolveLocale, type Locale } from '@/lib/locale';
import ChannelReplacementDialog from '@/components/admin/ChannelReplacementDialog';
import ChannelRetirementDialog, {
    ChannelRetirementTasksDialog,
    channelRetirementSuccessText,
    type ChannelRetirementTarget,
} from '@/components/admin/ChannelRetirementDialog';
import NewApiSyncDialog from '@/components/admin/NewApiSyncDialog';
import { channelGroupFailureText, type ChannelGroupFailure } from '@/lib/admin/channel-group-feedback';
import {
    CHANNEL_GROUP_MODEL_TYPES,
    countChannelGroupsByModelType,
    filterChannelGroups,
    type ChannelGroupBillingFilter,
    type ChannelGroupEnabledFilter,
    type ChannelGroupModelTypeFilter,
} from '@/lib/admin/channel-group-filter';
import {
    SELECTABLE_CHANNEL_GROUP_BILLING_UNITS,
    canonicalChannelGroupBillingUnit,
    channelGroupBillingUnitLabel,
    type NullableChannelGroupBillingUnit,
} from '@/lib/channel-group-billing-unit';

// ── Types ──

interface ChannelGroup {
    id: string;
    tenant_id: string | null;
    key: string;
    display_name: string;
    description: string | null;
    newapi_group: string;
    tier_level: number;
    enabled: boolean;
    is_default: boolean;
    billing_unit: NullableChannelGroupBillingUnit;
    newapi_channel_ids: number[];
    model_type_counts?: Partial<Record<Exclude<ChannelGroupModelTypeFilter, 'all'>, number>>;
    created_at: string;
    updated_at: string;
}

interface GroupFormData {
    key: string;
    display_name: string;
    newapi_group: string;
    description: string;
    tier_level: string;
    enabled: boolean;
    is_default: boolean;
    billing_unit: NullableChannelGroupBillingUnit;
    newapi_channel_ids: string;
}

// ── i18n ──

function getTexts(locale: Locale) {
    return locale === 'en'
        ? {
              sessionExpired: 'Your session has expired. Please sign in again.',
              title: 'Channel Groups',
              subtitle: 'Pool / official tiers — customers pick a tier when creating keys; new-api routes by group',
              refresh: 'Refresh',
              searchGroups: 'Search group name, new-api group, key, description or channel ID',
              billingFilter: 'Billing method',
              modelTypeFilter: 'Model type',
              allModelTypes: 'All model types',
              videoModels: 'Video',
              imageModels: 'Image',
              textModels: 'Text',
              audioModels: 'Audio',
              embeddingModels: 'Embedding',
              allBillingUnits: 'All billing methods',
              tokenBilling: 'Per token',
              requestBilling: 'Per request',
              secondBilling: 'Per second',
              unsetBilling: 'Not set',
              filterStatus: 'Status',
              allStatuses: 'All statuses',
              enabledOnly: 'Enabled',
              disabledOnly: 'Disabled',
              selectableOnly: 'User selectable',
              notSelectableOnly: 'Not user selectable',
              clearFilters: 'Clear filters',
              noMatches: 'No groups match these filters',
              showingGroups: 'Showing',
              ofGroups: 'of',
              groupsUnit: 'groups',
              loading: 'Loading...',
              newGroup: '+ New Tier',
              editGroup: 'Edit Tier',
              noGroups: 'No channel groups found',
              noGroupsHint: 'Click "+ New Tier" to register a customer-selectable tier.',
              colKey: 'Tier key',
              colName: 'Group name',
              colTierLevel: 'Sort',
              colDefault: 'Default',
              colEnabled: 'Enabled',
              colChannels: 'Registered channels',
              colBillingUnit: 'Billing unit',
              colActions: 'Actions',
              edit: 'Edit',
              delete: 'Delete',
              fieldKey: 'Tier key',
              fieldKeyHint:
                  'Leave blank to generate an identifier. Custom identifiers use lowercase letters, digits and hyphens. Existing identifiers cannot be changed.',
              fieldDisplayName: 'Display Name',
              fieldNewapiGroup: 'new-api group',
              newapiGroupWarning:
                  '⚠️ newapi_group is sent to new keys. It must exist in new-api and may belong to only one enabled Portal tier.',
              fieldDescription: 'Description',
              fieldDescriptionHint: 'Optional.',
              fieldTierLevel: 'Sort Order',
              fieldTierLevelHint: 'Lower numbers list first.',
              fieldEnabled: 'Enabled',
              fieldIsDefault: 'Default tier',
              fieldIsDefaultHint: 'New keys default to this tier (only one tier can be the default).',
              fieldChannels: 'Registered channel ids',
              fieldChannelsHint:
                  'Comma-separated new-api channel ids (e.g. 3, 5). At least one unique channel is required before enabling the tier.',
              fieldBillingUnit: 'Group billing unit',
              fieldBillingUnitHint:
                  'All models in this group use the same unit. Choose the unit configured for this group before syncing prices.',
              cancel: 'Cancel',
              save: 'Save',
              saving: 'Saving...',
              loadFailed: 'Failed to load channel groups',
              saveFailed: 'Failed to save channel group',
              yes: 'Yes',
              none: '—',
          }
        : {
              sessionExpired: '登录已过期,请重新登录',
              title: '渠道分组',
              subtitle: '动态档次配置 — 客户建 key 选档,new-api 按 group 路由',
              refresh: '刷新',
              searchGroups: '搜索分组名称、new-api 分组、档次 key、描述或渠道 ID',
              billingFilter: '计费方式',
              modelTypeFilter: '模型类型',
              allModelTypes: '全部模型类型',
              videoModels: '视频',
              imageModels: '图片',
              textModels: '文本',
              audioModels: '音频',
              embeddingModels: '嵌入',
              allBillingUnits: '全部计费方式',
              tokenBilling: '按 Token',
              requestBilling: '按次',
              secondBilling: '按秒',
              unsetBilling: '未设置',
              filterStatus: '状态',
              allStatuses: '全部状态',
              enabledOnly: '已启用',
              disabledOnly: '未启用',
              selectableOnly: '用户可选',
              notSelectableOnly: '用户不可选',
              clearFilters: '清除筛选',
              noMatches: '没有符合条件的分组',
              showingGroups: '显示',
              ofGroups: '/',
              groupsUnit: '个分组',
              loading: '加载中...',
              newGroup: '+ 新建档次',
              editGroup: '编辑档次',
              noGroups: '暂无渠道分组',
              noGroupsHint: '点击「+ 新建档次」注册一个客户可选的档次。',
              colKey: '档次 key',
              colName: '分组名称',
              colTierLevel: '排序',
              colDefault: '默认',
              colEnabled: '启用',
              colChannels: '登记渠道',
              colBillingUnit: '计费单位',
              colActions: '操作',
              edit: '编辑',
              delete: '删除',
              fieldKey: '档次 key',
              fieldKeyHint: '留空自动生成。自定义时使用小写字母、数字或连字符；已有标识不可修改。',
              fieldDisplayName: '显示名',
              fieldNewapiGroup: 'new-api group',
              newapiGroupWarning:
                  '⚠️ newapi_group 会下发给本档新建 Key。它必须已存在于 new-api，且只能归属于一个启用的 Portal 档次。',
              fieldDescription: '描述',
              fieldDescriptionHint: '可选。',
              fieldTierLevel: '排序',
              fieldTierLevelHint: '数字越小越靠前。',
              fieldEnabled: '启用',
              fieldIsDefault: '默认档次',
              fieldIsDefaultHint: '新建 key 默认选这一档(只能有一个档次为默认)。',
              fieldChannels: '登记渠道 id',
              fieldChannelsHint: '逗号分隔的 new-api 渠道 id(如 3, 5)。启用档次前至少登记一个唯一渠道。',
              fieldBillingUnit: '本组统一计费单位',
              fieldBillingUnitHint:
                  '本组所有模型按同一单位计费。请按 new-api 中该分组的实际计费方式选择，再执行目录同步。',
              cancel: '取消',
              save: '保存',
              saving: '保存中...',
              loadFailed: '加载渠道分组失败',
              saveFailed: '保存渠道分组失败',
              yes: '是',
              none: '—',
          };
}

// ── Helpers ──

/** Reject incomplete or malformed IDs instead of silently changing the intended channels. */
function parseChannelIds(raw: string): number[] | null {
    if (!raw.trim()) return [];
    const parts = raw.split(',').map((part) => part.trim());
    if (parts.some((part) => !/^\d+$/.test(part))) return null;
    const ids = parts.map(Number);
    return ids.every((id) => Number.isSafeInteger(id) && id > 0) ? ids : null;
}

const emptyForm: GroupFormData = {
    key: '',
    display_name: '',
    newapi_group: '',
    description: '',
    tier_level: '0',
    enabled: false,
    is_default: false,
    billing_unit: null,
    newapi_channel_ids: '',
};

function FilterChipRow({
    label,
    value,
    options,
    isDark,
    onChange,
}: {
    label: string;
    value: string;
    options: { value: string; label: string; count: number }[];
    isDark: boolean;
    onChange: (value: string) => void;
}) {
    const availableOptions = options.filter(
        (option) => option.value === 'all' || option.count > 0 || option.value === value,
    );
    return (
        <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-start">
            <span
                className={`shrink-0 pt-2 text-sm font-medium sm:w-24 ${isDark ? 'text-slate-300' : 'text-slate-600'}`}
            >
                {label}
            </span>
            <div className="flex flex-1 flex-wrap gap-2" role="group" aria-label={label}>
                {availableOptions.map((option) => {
                    const selected = value === option.value;
                    return (
                        <button
                            key={option.value}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => onChange(option.value)}
                            className={[
                                'inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-full border px-3 text-sm transition-colors',
                                selected
                                    ? isDark
                                        ? 'border-emerald-500 bg-emerald-500 text-white'
                                        : 'border-slate-900 bg-slate-900 text-white'
                                    : isDark
                                      ? 'border-slate-600 bg-slate-800 text-slate-200 hover:border-slate-400'
                                      : 'border-slate-200 bg-white text-slate-700 hover:border-slate-400',
                            ].join(' ')}
                        >
                            <span>{option.label}</span>
                            <span className={selected ? 'text-white/70' : isDark ? 'text-slate-400' : 'text-slate-500'}>
                                {option.count}
                            </span>
                        </button>
                    );
                })}
            </div>
        </div>
    );
}

// ── Main Content ──

function ChannelGroupsContent() {
    const searchParams = useSearchParams();
    const theme = searchParams.get('theme') === 'dark' ? 'dark' : 'light';
    const uiMode = searchParams.get('ui_mode') || 'standalone';
    const locale = resolveLocale(searchParams.get('lang'));
    const isDark = theme === 'dark';
    const isEmbedded = uiMode === 'embedded';
    const t = getTexts(locale);

    const [groups, setGroups] = useState<ChannelGroup[]>([]);
    const [searchQuery, setSearchQuery] = useState('');
    const [enabledFilter, setEnabledFilter] = useState<ChannelGroupEnabledFilter>('all');
    const [billingFilter, setBillingFilter] = useState<ChannelGroupBillingFilter>('all');
    const [modelTypeFilter, setModelTypeFilter] = useState<ChannelGroupModelTypeFilter>('all');
    const [mirrored, setMirrored] = useState(false);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [errorModels, setErrorModels] = useState<NonNullable<ChannelGroupFailure['models']>>([]);
    const [replacementGroup, setReplacementGroup] = useState<ChannelGroup | null>(null);
    const [emptyGroup, setEmptyGroup] = useState<string | null>(null);
    const [retirementTarget, setRetirementTarget] = useState<ChannelRetirementTarget | null>(null);
    const [retirementTasksOpen, setRetirementTasksOpen] = useState(false);
    const [success, setSuccess] = useState('');

    const operationError = (data: ChannelGroupFailure, fallback: string) => {
        setError(channelGroupFailureText(data, locale, fallback));
        setErrorModels(data.models ?? []);
    };

    // Edit / create modal state
    const [editModalOpen, setEditModalOpen] = useState(false);
    const [editingGroup, setEditingGroup] = useState<ChannelGroup | null>(null);
    const [form, setForm] = useState<GroupFormData>(emptyForm);
    const [saving, setSaving] = useState(false);
    const [syncOpen, setSyncOpen] = useState(false);

    const baseFilteredGroups = useMemo(
        () => filterChannelGroups(groups, searchQuery, enabledFilter, billingFilter),
        [billingFilter, enabledFilter, groups, searchQuery],
    );
    const filteredGroups = useMemo(
        () => filterChannelGroups(groups, searchQuery, enabledFilter, billingFilter, modelTypeFilter),
        [billingFilter, enabledFilter, groups, modelTypeFilter, searchQuery],
    );
    const modelTypeCounts = useMemo(() => countChannelGroupsByModelType(baseFilteredGroups), [baseFilteredGroups]);
    const billingCounts = useMemo(() => {
        const counts: Record<ChannelGroupBillingFilter, number> = {
            all: groups.length,
            token: 0,
            request: 0,
            second: 0,
            unset: 0,
        };
        for (const group of groups) {
            if (group.billing_unit === 'token') counts.token += 1;
            else if (group.billing_unit === 'second') counts.second += 1;
            else if (group.billing_unit === 'call' || group.billing_unit === 'image') counts.request += 1;
            else counts.unset += 1;
        }
        return counts;
    }, [groups]);
    const statusCounts = useMemo(
        () => ({
            enabled: groups.filter((group) => group.enabled).length,
            disabled: groups.filter((group) => !group.enabled).length,
        }),
        [groups],
    );

    // ── Fetch groups ──

    const fetchGroups = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            const res = await fetch('/api/admin/channel-groups');
            if (!res.ok) {
                if (res.status === 401) {
                    setError(t.sessionExpired);
                    return;
                }
                const data = await res.json().catch(() => ({}));
                setError(data.message || data.error || t.loadFailed);
                return;
            }
            const data = await res.json();
            setGroups(data.groups ?? []);
            setMirrored(data.source === 'newapi');
        } catch {
            setError(t.loadFailed);
        } finally {
            setLoading(false);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        fetchGroups();
    }, [fetchGroups]);

    useEffect(() => {
        if (!mirrored) return;
        const timer = setInterval(() => {
            if (document.visibilityState === 'visible') void fetchGroups();
        }, 60_000);
        return () => clearInterval(timer);
    }, [mirrored, fetchGroups]);

    // ── Modal handlers ──

    const openCreateModal = () => {
        setError('');
        setErrorModels([]);
        setEditingGroup(null);
        setForm(emptyForm);
        setEditModalOpen(true);
    };

    const openEditModal = (group: ChannelGroup) => {
        setError('');
        setErrorModels([]);
        setEditingGroup(group);
        setForm({
            key: group.key,
            display_name: group.display_name,
            newapi_group: group.newapi_group,
            description: group.description ?? '',
            tier_level: String(group.tier_level),
            enabled: group.enabled,
            is_default: group.is_default,
            billing_unit: canonicalChannelGroupBillingUnit(group.billing_unit),
            newapi_channel_ids: (group.newapi_channel_ids ?? []).join(', '),
        });
        setEditModalOpen(true);
    };

    const closeEditModal = () => {
        setEditModalOpen(false);
        setEditingGroup(null);
    };

    const handleSave = async () => {
        if (!form.display_name.trim() || !form.newapi_group.trim()) return;
        const channelIds = parseChannelIds(form.newapi_channel_ids);
        if (!channelIds) {
            operationError(
                {
                    error: 'invalid_input',
                    issues: {
                        newapi_channel_ids: [
                            locale === 'en'
                                ? 'Enter positive integers separated by commas.'
                                : '请填写正整数，以英文逗号分隔。',
                        ],
                    },
                },
                t.saveFailed,
            );
            return;
        }

        setSaving(true);
        setError('');

        const desc = form.description.trim();
        const body: Record<string, unknown> = mirrored
            ? { billing_unit: form.billing_unit }
            : {
                  display_name: form.display_name.trim(),
                  newapi_group: form.newapi_group.trim(),
                  description: desc === '' ? null : desc,
                  tier_level: parseInt(form.tier_level, 10) || 0,
                  enabled: form.enabled,
                  is_default: form.is_default,
                  newapi_channel_ids: channelIds,
                  billing_unit: form.billing_unit,
              };
        // key only on create (not editable on PUT)
        if (!editingGroup && form.key.trim()) {
            body.key = form.key.trim();
        }

        try {
            const url = editingGroup ? `/api/admin/channel-groups/${editingGroup.id}` : '/api/admin/channel-groups';
            const method = editingGroup ? 'PUT' : 'POST';

            const res = await fetch(url, {
                method,
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });

            if (!res.ok) {
                if (res.status === 401) {
                    setError(t.sessionExpired);
                    return;
                }
                const data = await res.json().catch(() => ({}));
                operationError(data, t.saveFailed);
                return;
            }

            closeEditModal();
            fetchGroups();
        } catch {
            setError(t.saveFailed);
        } finally {
            setSaving(false);
        }
    };

    // ── Delete handler ──

    const handleDelete = (group: ChannelGroup) => {
        setError('');
        setErrorModels([]);
        setSuccess('');
        setRetirementTarget({ kind: 'group', groupId: group.id });
    };

    // ── Toggle enabled ──

    const handleToggleEnabled = async (group: ChannelGroup) => {
        setError('');
        try {
            const res = await fetch(`/api/admin/channel-groups/${group.id}`, {
                method: 'PUT',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: !group.enabled }),
            });
            if (!res.ok) {
                if (res.status === 401) {
                    setError(t.sessionExpired);
                    return;
                }
                const data = await res.json().catch(() => ({}));
                operationError(data, t.saveFailed);
                return;
            }
            setGroups((prev) => prev.map((g) => (g.id === group.id ? { ...g, enabled: !g.enabled } : g)));
        } catch {
            setError(t.saveFailed);
        }
    };

    const setDefaultGroup = async (group: ChannelGroup) => {
        setSaving(true);
        setError('');
        try {
            const res = await fetch(`/api/admin/channel-groups/${group.id}`, {
                method: 'PUT',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ is_default: true }),
            });
            if (!res.ok) operationError(await res.json().catch(() => ({})), t.saveFailed);
            else await fetchGroups();
        } catch {
            setError(t.saveFailed);
        } finally {
            setSaving(false);
        }
    };

    // ── Shared styles ──

    const btnBase = [
        'inline-flex items-center rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
        isDark
            ? 'border-slate-600 text-slate-200 hover:bg-slate-800'
            : 'border-slate-300 text-slate-700 hover:bg-slate-100',
    ].join(' ');

    const inputCls = [
        'w-full rounded-lg border px-3 py-2 text-sm transition-colors focus:outline-none focus:ring-2 focus:ring-emerald-500/50',
        isDark
            ? 'border-slate-600 bg-slate-700 text-slate-100 placeholder-slate-400'
            : 'border-slate-300 bg-white text-slate-900 placeholder-slate-400',
    ].join(' ');

    const readonlyInputCls = [
        'w-full rounded-lg border px-3 py-2 text-sm cursor-not-allowed font-mono',
        isDark ? 'border-slate-700 bg-slate-800 text-slate-400' : 'border-slate-200 bg-slate-100 text-slate-500',
    ].join(' ');

    const labelCls = ['block text-sm font-medium mb-1', isDark ? 'text-slate-300' : 'text-slate-700'].join(' ');
    const billingUnitField = (id: string) => (
        <div>
            <label className={labelCls} htmlFor={id}>
                {t.fieldBillingUnit}
            </label>
            <select
                id={id}
                value={form.billing_unit ?? ''}
                onChange={(e) =>
                    setForm({ ...form, billing_unit: (e.target.value || null) as NullableChannelGroupBillingUnit })
                }
                className={inputCls}
            >
                <option value="">{channelGroupBillingUnitLabel(null, locale === 'en')}</option>
                {SELECTABLE_CHANNEL_GROUP_BILLING_UNITS.map((unit) => (
                    <option key={unit} value={unit}>
                        {channelGroupBillingUnitLabel(unit, locale === 'en')}
                    </option>
                ))}
            </select>
            <p className={`mt-1 text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>{t.fieldBillingUnitHint}</p>
        </div>
    );

    // ── Render ──

    return (
        <PayPageLayout
            isDark={isDark}
            isEmbedded={isEmbedded}
            maxWidth="full"
            title={t.title}
            subtitle={
                mirrored
                    ? locale === 'en'
                        ? 'Groups follow new-api. Change groups in new-api; choose the default here.'
                        : '分组与 new-api 同步。删除前请先解除渠道关联，再核对 Key 和账号去向。'
                    : t.subtitle
            }
            locale={locale}
            actions={
                <button type="button" onClick={fetchGroups} className={btnBase}>
                    {t.refresh}
                </button>
            }
        >
            {mirrored && !loading && !groups.some((group) => group.enabled && group.is_default) && (
                <p
                    role="status"
                    className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"
                >
                    {locale === 'en'
                        ? 'Choose a user-selectable default group so new customers can finish registration.'
                        : '请选择一个用户可选分组作为默认分组，新用户才能完成开户。'}
                </p>
            )}
            {/* Error banner */}
            {success && (
                <p
                    role="status"
                    className={`mb-4 rounded-lg border p-3 text-sm ${isDark ? 'border-emerald-700 bg-emerald-950/40 text-emerald-200' : 'border-emerald-200 bg-emerald-50 text-emerald-800'}`}
                >
                    {success}
                </p>
            )}
            {error && !editModalOpen && (
                <div
                    role="alert"
                    className={`mb-4 rounded-lg border p-3 text-sm ${isDark ? 'border-red-800 bg-red-950/50 text-red-400' : 'border-red-200 bg-red-50 text-red-600'}`}
                >
                    {error}
                    {errorModels.length > 0 && (
                        <>
                            <p className="mt-2 break-words">
                                {errorModels.map((model) => `${model.slug} (#${model.channel_id})`).join('、')}
                            </p>
                            <a
                                className="mt-2 inline-block underline"
                                href={`/admin/models?lang=${locale}&theme=${theme}`}
                            >
                                {locale === 'en' ? 'Open model management' : '前往模型管理'}
                            </a>
                        </>
                    )}
                    <button onClick={() => setError('')} className="ml-2 opacity-60 hover:opacity-100">
                        ✕
                    </button>
                </div>
            )}

            {/* Action buttons */}
            <div className="mb-4 flex flex-wrap gap-2 justify-end">
                <button type="button" onClick={() => setRetirementTasksOpen(true)} className={btnBase}>
                    {locale === 'en' ? 'Deletion tasks and leftover keys' : '删除任务与遗留 Key'}
                </button>
                <button type="button" onClick={() => setSyncOpen(true)} className={btnBase}>
                    {locale === 'en' ? 'Update catalog from new-api' : '从 new-api 更新目录'}
                </button>
                {!mirrored && (
                    <button
                        type="button"
                        onClick={openCreateModal}
                        className="inline-flex items-center rounded-lg border border-emerald-500 bg-emerald-500 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-emerald-600"
                    >
                        {t.newGroup}
                    </button>
                )}
            </div>

            {!loading && groups.length > 0 && (
                <section
                    aria-label={locale === 'en' ? 'Filter channel groups' : '筛选渠道分组'}
                    className={`mb-4 rounded-xl border p-4 ${isDark ? 'border-slate-700 bg-slate-800/50' : 'border-slate-200 bg-white'}`}
                >
                    <label className="relative mb-4 block max-w-xl">
                        <span className="sr-only">{t.searchGroups}</span>
                        <Search
                            aria-hidden="true"
                            size={16}
                            className={`pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 ${isDark ? 'text-slate-400' : 'text-slate-500'}`}
                        />
                        <input
                            type="search"
                            value={searchQuery}
                            onChange={(event) => setSearchQuery(event.target.value)}
                            placeholder={t.searchGroups}
                            className={`${inputCls} pl-9`}
                            aria-label={t.searchGroups}
                        />
                    </label>
                    <FilterChipRow
                        label={t.modelTypeFilter}
                        value={modelTypeFilter}
                        isDark={isDark}
                        options={[
                            { value: 'all', label: t.allModelTypes, count: baseFilteredGroups.length },
                            ...CHANNEL_GROUP_MODEL_TYPES.map((type) => ({
                                value: type,
                                label:
                                    type === 'video'
                                        ? t.videoModels
                                        : type === 'image'
                                          ? t.imageModels
                                          : type === 'text'
                                            ? t.textModels
                                            : type === 'audio'
                                              ? t.audioModels
                                              : t.embeddingModels,
                                count: modelTypeCounts[type] ?? 0,
                            })).filter((option) => option.count > 0 || option.value === modelTypeFilter),
                        ]}
                        onChange={(value) => setModelTypeFilter(value as ChannelGroupModelTypeFilter)}
                    />
                    <FilterChipRow
                        label={t.billingFilter}
                        value={billingFilter}
                        isDark={isDark}
                        options={[
                            { value: 'all', label: t.allBillingUnits, count: billingCounts.all },
                            { value: 'token', label: t.tokenBilling, count: billingCounts.token },
                            { value: 'request', label: t.requestBilling, count: billingCounts.request },
                            { value: 'second', label: t.secondBilling, count: billingCounts.second },
                            { value: 'unset', label: t.unsetBilling, count: billingCounts.unset },
                        ]}
                        onChange={(value) => setBillingFilter(value as ChannelGroupBillingFilter)}
                    />
                    <FilterChipRow
                        label={t.filterStatus}
                        value={enabledFilter}
                        isDark={isDark}
                        options={[
                            { value: 'all', label: t.allStatuses, count: groups.length },
                            {
                                value: 'enabled',
                                label: mirrored ? t.selectableOnly : t.enabledOnly,
                                count: statusCounts.enabled,
                            },
                            {
                                value: 'disabled',
                                label: mirrored ? t.notSelectableOnly : t.disabledOnly,
                                count: statusCounts.disabled,
                            },
                        ]}
                        onChange={(value) => setEnabledFilter(value as ChannelGroupEnabledFilter)}
                    />
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                        <span className={`text-xs ${isDark ? 'text-slate-400' : 'text-slate-500'}`} role="status">
                            {t.showingGroups} {filteredGroups.length} {t.ofGroups} {groups.length} {t.groupsUnit}
                        </span>
                        {(searchQuery ||
                            enabledFilter !== 'all' ||
                            billingFilter !== 'all' ||
                            modelTypeFilter !== 'all') && (
                            <button
                                type="button"
                                onClick={() => {
                                    setSearchQuery('');
                                    setEnabledFilter('all');
                                    setBillingFilter('all');
                                    setModelTypeFilter('all');
                                }}
                                className={`cursor-pointer border-0 bg-transparent py-1 text-xs hover:underline ${isDark ? 'text-emerald-300' : 'text-emerald-700'}`}
                            >
                                {t.clearFilters}
                            </button>
                        )}
                    </div>
                </section>
            )}

            {/* Group table */}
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
                ) : groups.length === 0 ? (
                    <div className={`py-12 text-center ${isDark ? 'text-slate-400' : 'text-gray-500'}`}>
                        <p className="text-base font-medium">{t.noGroups}</p>
                        <p className="mt-1 text-sm opacity-70">
                            {mirrored
                                ? locale === 'en'
                                    ? 'Create groups in new-api, then refresh.'
                                    : '请在 new-api 创建分组，然后刷新。'
                                : t.noGroupsHint}
                        </p>
                    </div>
                ) : filteredGroups.length === 0 ? (
                    <div className={`py-12 text-center ${isDark ? 'text-slate-400' : 'text-gray-500'}`}>
                        <p className="text-base font-medium">{t.noMatches}</p>
                    </div>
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
                                {!mirrored && <th className="px-4 py-3 text-left font-medium">{t.colKey}</th>}
                                <th className="px-4 py-3 text-left font-medium">{t.colName}</th>
                                <th className="px-4 py-3 text-center font-medium">{t.colTierLevel}</th>
                                <th className="px-4 py-3 text-center font-medium">{t.colDefault}</th>
                                <th className="px-4 py-3 text-center font-medium">
                                    {mirrored ? (locale === 'en' ? 'User selectable' : '用户可选') : t.colEnabled}
                                </th>
                                <th className="px-4 py-3 text-left font-medium">
                                    {mirrored ? (locale === 'en' ? 'Channels' : '所属渠道') : t.colChannels}
                                </th>
                                <th className="px-4 py-3 text-center font-medium">{t.colBillingUnit}</th>
                                <th className="px-4 py-3 text-right font-medium">{t.colActions}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {filteredGroups.map((group) => {
                                const channels =
                                    group.newapi_channel_ids && group.newapi_channel_ids.length > 0
                                        ? group.newapi_channel_ids.join(', ')
                                        : t.none;
                                return (
                                    <tr
                                        key={group.id}
                                        className={[
                                            'border-b transition-colors',
                                            isDark
                                                ? 'border-slate-700/50 hover:bg-slate-700/30'
                                                : 'border-slate-100 hover:bg-slate-50',
                                        ].join(' ')}
                                    >
                                        {!mirrored && (
                                            <td
                                                className={`px-4 py-3 font-mono text-xs ${isDark ? 'text-slate-100' : 'text-slate-900'}`}
                                            >
                                                {group.key}
                                            </td>
                                        )}
                                        <td
                                            className={`px-4 py-3 font-medium ${isDark ? 'text-slate-100' : 'text-slate-900'}`}
                                        >
                                            <BillingGroupLabel
                                                name={group.newapi_group}
                                                description={group.display_name}
                                            />
                                            {!mirrored && group.description && (
                                                <div
                                                    className={`text-xs font-normal ${isDark ? 'text-slate-500' : 'text-slate-400'}`}
                                                >
                                                    {group.description}
                                                </div>
                                            )}
                                        </td>
                                        <td
                                            className={`px-4 py-3 text-center ${isDark ? 'text-slate-400' : 'text-slate-500'}`}
                                        >
                                            {group.tier_level}
                                        </td>
                                        <td className="px-4 py-3 text-center">
                                            {group.is_default ? (
                                                <span
                                                    className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${isDark ? 'bg-emerald-500/20 text-emerald-300' : 'bg-emerald-50 text-emerald-700'}`}
                                                >
                                                    ✓ {t.yes}
                                                </span>
                                            ) : (
                                                <span className={isDark ? 'text-slate-600' : 'text-slate-300'}>
                                                    {t.none}
                                                </span>
                                            )}
                                        </td>
                                        <td className="px-4 py-3 text-center">
                                            <button
                                                type="button"
                                                disabled={mirrored}
                                                aria-label={`${group.newapi_group} ${mirrored ? (locale === 'en' ? 'user selectable' : '用户可选') : t.colEnabled}`}
                                                onClick={() => handleToggleEnabled(group)}
                                                className={[
                                                    'relative inline-flex h-5 w-9 items-center rounded-full transition-colors',
                                                    group.enabled
                                                        ? 'bg-emerald-500'
                                                        : isDark
                                                          ? 'bg-slate-600'
                                                          : 'bg-slate-300',
                                                ].join(' ')}
                                                aria-pressed={group.enabled}
                                            >
                                                <span
                                                    className={[
                                                        'inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform',
                                                        group.enabled ? 'translate-x-4.5' : 'translate-x-0.5',
                                                    ].join(' ')}
                                                />
                                            </button>
                                        </td>
                                        <td
                                            className={`px-4 py-3 font-mono text-xs ${isDark ? 'text-slate-400' : 'text-slate-500'}`}
                                        >
                                            {channels}
                                        </td>
                                        <td
                                            className={`px-4 py-3 text-center ${isDark ? 'text-slate-300' : 'text-slate-600'}`}
                                        >
                                            {channelGroupBillingUnitLabel(group.billing_unit, locale === 'en')}
                                        </td>
                                        <td className="px-4 py-3 text-right">
                                            {mirrored ? (
                                                <div className="inline-flex gap-1">
                                                    <button
                                                        type="button"
                                                        onClick={() => openEditModal(group)}
                                                        className={btnBase}
                                                    >
                                                        {locale === 'en' ? 'Billing unit' : '设置计费单位'}
                                                    </button>
                                                    {group.enabled && !group.is_default && (
                                                        <button
                                                            type="button"
                                                            disabled={saving}
                                                            onClick={() => setDefaultGroup(group)}
                                                            className={btnBase}
                                                        >
                                                            {locale === 'en' ? 'Set as default' : '设为默认'}
                                                        </button>
                                                    )}
                                                    <button
                                                        type="button"
                                                        disabled={saving}
                                                        onClick={() => {
                                                            setError('');
                                                            setSuccess('');
                                                            setEmptyGroup(group.id);
                                                        }}
                                                        className="min-h-11 whitespace-nowrap rounded-lg px-3 text-xs font-medium text-rose-600 transition-colors hover:bg-rose-500/10 dark:text-rose-400"
                                                    >
                                                        {t.delete}
                                                    </button>
                                                </div>
                                            ) : (
                                                <div className="inline-flex gap-1">
                                                    {group.enabled && group.newapi_channel_ids.length > 0 && (
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                setError('');
                                                                setSuccess('');
                                                                setReplacementGroup(group);
                                                            }}
                                                            className={`min-h-11 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium ${isDark ? 'text-emerald-300 hover:bg-emerald-500/20' : 'text-emerald-700 hover:bg-emerald-50'}`}
                                                        >
                                                            {locale === 'en' ? 'Replace channel' : '替换渠道'}
                                                        </button>
                                                    )}
                                                    <button
                                                        type="button"
                                                        onClick={() => openEditModal(group)}
                                                        className={[
                                                            'rounded-md px-2 py-1 text-xs font-medium transition-colors',
                                                            isDark
                                                                ? 'text-indigo-400 hover:bg-indigo-500/20'
                                                                : 'text-indigo-600 hover:bg-indigo-50',
                                                        ].join(' ')}
                                                    >
                                                        {t.edit}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => handleDelete(group)}
                                                        className={[
                                                            'rounded-md px-2 py-1 text-xs font-medium transition-colors',
                                                            isDark
                                                                ? 'text-red-400 hover:bg-red-500/20'
                                                                : 'text-red-600 hover:bg-red-50',
                                                        ].join(' ')}
                                                    >
                                                        {t.delete}
                                                    </button>
                                                </div>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
            </div>

            {/* Mirrored new-api groups allow only this Portal-owned setting. */}
            {editModalOpen && mirrored && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
                    <div
                        className={[
                            'relative w-full max-w-lg overflow-y-auto rounded-2xl border p-6 shadow-2xl',
                            isDark ? 'border-slate-700 bg-slate-800' : 'border-slate-200 bg-white',
                        ].join(' ')}
                        style={{ maxHeight: '90vh' }}
                    >
                        <h2 className={`mb-5 text-lg font-semibold ${isDark ? 'text-slate-100' : 'text-slate-900'}`}>
                            {locale === 'en' ? 'Set group billing unit' : '设置分组计费单位'}
                        </h2>
                        {error && (
                            <div
                                role="alert"
                                className={`mb-4 rounded-lg border p-3 text-sm ${isDark ? 'border-red-700 bg-red-950/40 text-red-200' : 'border-red-200 bg-red-50 text-red-700'}`}
                            >
                                {error}
                            </div>
                        )}
                        <div className="space-y-4">{billingUnitField('mirrored-channel-group-billing-unit')}</div>
                        <div className="mt-6 flex justify-end gap-3">
                            <button
                                type="button"
                                onClick={closeEditModal}
                                className={[
                                    'rounded-lg px-4 py-2 text-sm font-medium transition-colors',
                                    isDark ? 'text-slate-400 hover:bg-slate-700' : 'text-slate-600 hover:bg-slate-100',
                                ].join(' ')}
                            >
                                {t.cancel}
                            </button>
                            <button
                                type="button"
                                onClick={handleSave}
                                disabled={saving || !form.billing_unit}
                                className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-600 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                                {saving ? t.saving : t.save}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* ── Edit / Create Modal ── */}
            {editModalOpen && !mirrored && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
                    <div
                        className={[
                            'relative w-full max-w-lg overflow-y-auto rounded-2xl border p-6 shadow-2xl',
                            isDark ? 'border-slate-700 bg-slate-800' : 'border-slate-200 bg-white',
                        ].join(' ')}
                        style={{ maxHeight: '90vh' }}
                    >
                        <h2 className={`mb-5 text-lg font-semibold ${isDark ? 'text-slate-100' : 'text-slate-900'}`}>
                            {editingGroup ? t.editGroup : t.newGroup}
                        </h2>

                        {error && (
                            <div
                                role="alert"
                                className={`mb-4 rounded-lg border p-3 text-sm ${isDark ? 'border-red-700 bg-red-950/40 text-red-200' : 'border-red-200 bg-red-50 text-red-700'}`}
                            >
                                <p>{error}</p>
                                {errorModels.length > 0 && (
                                    <p className="mt-2 break-words">
                                        {errorModels.map((model) => `${model.slug} (#${model.channel_id})`).join('、')}
                                    </p>
                                )}
                            </div>
                        )}

                        <div className="space-y-4">
                            {billingUnitField('channel-group-billing-unit')}
                            {/* Tier key */}
                            <details open={!!editingGroup}>
                                <summary
                                    className={`cursor-pointer text-sm ${isDark ? 'text-slate-300' : 'text-slate-600'}`}
                                >
                                    {editingGroup
                                        ? t.fieldKey
                                        : locale === 'en'
                                          ? 'Advanced settings (optional)'
                                          : '高级设置（可选）'}
                                </summary>
                                <div className="mt-3">
                                    <label className={labelCls} htmlFor="channel-group-key">
                                        {t.fieldKey}
                                    </label>
                                    <input
                                        id="channel-group-key"
                                        type="text"
                                        value={form.key}
                                        onChange={(e) => setForm({ ...form, key: e.target.value })}
                                        className={editingGroup ? readonlyInputCls : [inputCls, 'font-mono'].join(' ')}
                                        readOnly={!!editingGroup}
                                        placeholder={locale === 'en' ? 'Generate automatically' : '留空自动生成'}
                                    />
                                    <p className={`mt-1 text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                        {editingGroup
                                            ? locale === 'en'
                                                ? 'This existing identifier cannot be changed.'
                                                : '已有档次标识不可修改。'
                                            : t.fieldKeyHint}
                                    </p>
                                </div>
                            </details>

                            {/* Display Name */}
                            <div>
                                <label className={labelCls}>{t.fieldDisplayName}</label>
                                <input
                                    type="text"
                                    value={form.display_name}
                                    onChange={(e) => setForm({ ...form, display_name: e.target.value })}
                                    className={inputCls}
                                    placeholder={locale === 'en' ? 'Promotional route' : '特惠线路'}
                                    required
                                />
                            </div>

                            {/* new-api group (with strong warning) */}
                            <div>
                                <label className={labelCls}>{t.fieldNewapiGroup}</label>
                                <input
                                    type="text"
                                    value={form.newapi_group}
                                    onChange={(e) => setForm({ ...form, newapi_group: e.target.value })}
                                    className={[inputCls, 'font-mono'].join(' ')}
                                    placeholder="GPT-特惠反代"
                                    required
                                />
                                <div
                                    className={[
                                        'mt-2 rounded-lg border p-2.5 text-xs leading-relaxed',
                                        isDark
                                            ? 'border-amber-700/60 bg-amber-950/40 text-amber-300'
                                            : 'border-amber-300 bg-amber-50 text-amber-800',
                                    ].join(' ')}
                                >
                                    {t.newapiGroupWarning}
                                </div>
                            </div>

                            {/* Description */}
                            <div>
                                <label className={labelCls}>{t.fieldDescription}</label>
                                <input
                                    type="text"
                                    value={form.description}
                                    onChange={(e) => setForm({ ...form, description: e.target.value })}
                                    className={inputCls}
                                    placeholder={locale === 'en' ? 'Optional' : '可选'}
                                />
                                <p className={`mt-1 text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                    {t.fieldDescriptionHint}
                                </p>
                            </div>

                            {/* Tier Level (sort) */}
                            <div>
                                <label className={labelCls}>{t.fieldTierLevel}</label>
                                <input
                                    type="number"
                                    min="0"
                                    value={form.tier_level}
                                    onChange={(e) => setForm({ ...form, tier_level: e.target.value })}
                                    className={inputCls}
                                />
                                <p className={`mt-1 text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                    {t.fieldTierLevelHint}
                                </p>
                            </div>

                            {/* Registered channel ids */}
                            <div>
                                {editingGroup?.enabled && editingGroup.newapi_channel_ids.length > 0 && (
                                    <div
                                        className={`mb-3 rounded-lg border p-3 text-sm ${isDark ? 'border-emerald-800 bg-emerald-950/30' : 'border-emerald-200 bg-emerald-50'}`}
                                    >
                                        <p>
                                            {locale === 'en'
                                                ? 'Changing providers? Replace a channel to migrate model references together.'
                                                : '更换渠道时，使用「替换渠道」自动迁移模型引用，无需逐个修改 JSON。'}
                                        </p>
                                        <button
                                            type="button"
                                            className="mt-2 min-h-11 font-medium underline"
                                            onClick={() => {
                                                setReplacementGroup(editingGroup);
                                                closeEditModal();
                                                setError('');
                                                setSuccess('');
                                            }}
                                        >
                                            {locale === 'en' ? 'Replace channel…' : '替换渠道…'}
                                        </button>
                                    </div>
                                )}
                                <label className={labelCls}>{t.fieldChannels}</label>
                                <input
                                    type="text"
                                    value={form.newapi_channel_ids}
                                    onChange={(e) => setForm({ ...form, newapi_channel_ids: e.target.value })}
                                    className={[inputCls, 'font-mono'].join(' ')}
                                    placeholder="3, 5"
                                />
                                <p className={`mt-1 text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                    {t.fieldChannelsHint}
                                </p>
                            </div>

                            {/* Enabled toggle */}
                            <div className="flex items-center gap-3">
                                <button
                                    type="button"
                                    onClick={() => setForm({ ...form, enabled: !form.enabled })}
                                    className={[
                                        'relative inline-flex h-6 w-11 items-center rounded-full transition-colors',
                                        form.enabled ? 'bg-emerald-500' : isDark ? 'bg-slate-600' : 'bg-slate-300',
                                    ].join(' ')}
                                    aria-pressed={form.enabled}
                                >
                                    <span
                                        className={[
                                            'inline-block h-4 w-4 rounded-full bg-white transition-transform',
                                            form.enabled ? 'translate-x-6' : 'translate-x-1',
                                        ].join(' ')}
                                    />
                                </button>
                                <span className={`text-sm ${isDark ? 'text-slate-300' : 'text-slate-700'}`}>
                                    {t.fieldEnabled}
                                </span>
                            </div>

                            {/* Default tier checkbox */}
                            <div>
                                <label className="flex items-center gap-3">
                                    <input
                                        type="checkbox"
                                        checked={form.is_default}
                                        onChange={(e) => setForm({ ...form, is_default: e.target.checked })}
                                        className="h-4 w-4 rounded border-slate-400 text-emerald-500 focus:ring-emerald-500/50"
                                    />
                                    <span className={`text-sm ${isDark ? 'text-slate-300' : 'text-slate-700'}`}>
                                        {t.fieldIsDefault}
                                    </span>
                                </label>
                                <p className={`mt-1 text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                    {t.fieldIsDefaultHint}
                                </p>
                            </div>
                        </div>

                        {/* Actions */}
                        <div className="mt-6 flex justify-end gap-3">
                            <button
                                type="button"
                                onClick={closeEditModal}
                                className={[
                                    'rounded-lg px-4 py-2 text-sm font-medium transition-colors',
                                    isDark ? 'text-slate-400 hover:bg-slate-700' : 'text-slate-600 hover:bg-slate-100',
                                ].join(' ')}
                            >
                                {t.cancel}
                            </button>
                            <button
                                type="button"
                                onClick={handleSave}
                                disabled={saving || !form.display_name.trim() || !form.newapi_group.trim()}
                                className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-600 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {saving ? t.saving : t.save}
                            </button>
                        </div>
                    </div>
                </div>
            )}
            {syncOpen && (
                <NewApiSyncDialog
                    locale={locale}
                    isDark={isDark}
                    onClose={() => setSyncOpen(false)}
                    onComplete={() => void fetchGroups()}
                />
            )}
            {replacementGroup && (
                <ChannelReplacementDialog
                    key={replacementGroup.id}
                    groupId={replacementGroup.id}
                    locale={locale}
                    isDark={isDark}
                    onClose={() => setReplacementGroup(null)}
                    onComplete={(preview) => {
                        setReplacementGroup(null);
                        setSuccess(
                            locale === 'en'
                                ? `Replaced #${preview.source_channel_id} with #${preview.target.id}; updated ${preview.models.length} models. Prices and customer keys are unchanged.`
                                : `已将渠道 #${preview.source_channel_id} 替换为 #${preview.target.id}，同步更新 ${preview.models.length} 个模型。已有价格和客户 Key 保持不变。`,
                        );
                        void fetchGroups();
                    }}
                />
            )}
            {emptyGroup && (
                <EmptyGroupDialog
                    groupId={emptyGroup}
                    en={locale === 'en'}
                    isDark={isDark}
                    onClose={() => setEmptyGroup(null)}
                    onJob={(jobId) => {
                        setEmptyGroup(null);
                        setRetirementTarget({ kind: 'job', jobId });
                    }}
                />
            )}
            {retirementTarget && (
                <ChannelRetirementDialog
                    target={retirementTarget}
                    locale={locale}
                    isDark={isDark}
                    onClose={() => {
                        setRetirementTarget(null);
                        void fetchGroups();
                    }}
                    onOpenTasks={() => {
                        setRetirementTarget(null);
                        setRetirementTasksOpen(true);
                    }}
                    onComplete={(result) => {
                        setRetirementTarget(null);
                        setSuccess(channelRetirementSuccessText(result, locale === 'en'));
                        void fetchGroups();
                    }}
                />
            )}
            {retirementTasksOpen && (
                <ChannelRetirementTasksDialog
                    locale={locale}
                    isDark={isDark}
                    onClose={() => setRetirementTasksOpen(false)}
                    onOpen={(target) => {
                        setRetirementTasksOpen(false);
                        setRetirementTarget(target);
                    }}
                />
            )}
        </PayPageLayout>
    );
}

function ChannelGroupsPageFallback() {
    const searchParams = useSearchParams();
    const locale = resolveLocale(searchParams.get('lang'));

    return (
        <div className="flex min-h-screen items-center justify-center">
            <div className="text-slate-500">{locale === 'en' ? 'Loading...' : '加载中...'}</div>
        </div>
    );
}

export default function ChannelGroupsPage() {
    return (
        <Suspense fallback={<ChannelGroupsPageFallback />}>
            <ChannelGroupsContent />
        </Suspense>
    );
}
