'use client';

import { useSearchParams } from 'next/navigation';
import { useState, useEffect, useCallback, Suspense } from 'react';
import PayPageLayout from '@/components/PayPageLayout';
import { BillingGroupLabel } from '@/components/admin/BillingGroupLabel';
import ModelPublishDialog from '@/components/admin/ModelPublishDialog';
import type { ModelPublishPreview, ModelPublishSelection } from '@/lib/admin/model-publish';
import GlobalModelRetirementDialog, {
    type GlobalModelRetirementPreview,
} from '@/components/admin/GlobalModelRetirementDialog';
import { StudioCell, StudioDialog, useStudioSettings } from '@/components/admin/StudioModelSettings';
import NewApiSyncDialog from '@/components/admin/NewApiSyncDialog';
import PaginationBar from '@/components/PaginationBar';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { resolveLocale, type Locale } from '@/lib/locale';
import { PLAZA_MODEL_TYPE_FILTERS, type PlazaModelTypeFilter } from '@/lib/models/plaza-type-filter';

// ── Types ──

type Modality = 'chat' | 'image' | 'embedding';

interface UpstreamEntry {
    channel_id: number;
    upstream_model: string;
}

interface CatalogModel {
    id: string;
    tenant_id: string | null;
    slug: string;
    display_name: string;
    vendor: string;
    modality: Modality;
    upstream_description: string | null;
    description_override: string | null;
    context_window: number | null;
    enabled: boolean;
    archived: boolean;
    sort_order: number;
    upstream_map: Record<string, UpstreamEntry>;
    pending_upstream_map?: Record<string, UpstreamEntry>;
    pricing_draft?: boolean;
    created_at: string;
    updated_at: string;
}

interface RoutingLabels {
    tiers: Record<string, Record<string, { display_name: string; newapi_group: string }>>;
    channels: Record<string, { name: string | null }>;
}

interface ModelsResponse {
    models: CatalogModel[];
    total: number;
    page: number;
    page_size: number;
    total_pages: number;
    model_type_counts?: Partial<Record<PlazaModelTypeFilter, number>>;
    model_type_total?: number;
    labels?: RoutingLabels;
}

interface ModelFormData {
    slug: string;
    display_name: string;
    vendor: string;
    modality: Modality;
    description_override: string;
    context_window: string;
    sort_order: string;
    enabled: boolean;
    upstream_map: string;
}

const MODALITIES: Modality[] = ['chat', 'image', 'embedding'];

const DEFAULT_UPSTREAM_MAP = '{}';

// ── i18n ──

function getTexts(locale: Locale) {
    return locale === 'en'
        ? {
              sessionExpired: 'Your session has expired. Please sign in again.',
              title: 'Model Management',
              subtitle: 'Model catalog — Portal manages models; new-api handles channel weights and priority',
              refresh: 'Refresh',
              syncDescriptions: 'Sync upstream descriptions',
              syncingDescriptions: 'Syncing descriptions...',
              descriptionsSynced: (count: number, special: number, official: number) =>
                  `Updated ${count} descriptions. Found upstream text for ${special} SD Special SKUs and ${official} SD Official models.`,
              descriptionSourcesUnavailable: (sources: string[]) => `Could not read ${sources.join(', ')}.`,
              descriptionsSyncFailed: 'Failed to sync upstream descriptions',
              publish: 'Sync to new-api',
              publishing: 'Syncing...',
              publishSuccess: 'Selected model mappings synced to new-api.',
              publishFailed: 'Model catalog sync failed',
              importCatalog: 'Import from new-api',
              loading: 'Loading...',
              newModel: '+ New Model',
              editModel: 'Edit Model',
              noModels: 'No models found',
              noModelsHint: 'Click "+ New Model" to add one to the catalog.',
              noFilteredModels: 'No models match the current filters.',
              noFilteredModelsHint: 'Adjust the filters or click Clear.',
              searchPlaceholder: 'Search name or slug…',
              vendorPlaceholder: 'Vendor…',
              allModalities: 'All types',
              modelTypeFilter: 'Model category',
              allModelTypes: 'All model types',
              modelTypeVideo: 'Video',
              modelTypeImage: 'Image',
              modelTypeText: 'Text',
              modelTypeAudio: 'Audio',
              modelTypeEmbedding: 'Embedding',
              allStatuses: 'All statuses',
              enabledStatus: 'Enabled',
              disabledStatus: 'Disabled',
              showArchived: 'Show archived models',
              archiveScope: 'Only hides models from this management list.',
              search: 'Search',
              clear: 'Clear',
              colName: 'Name',
              colVendor: 'Vendor',
              colModality: 'Type',
              colUpstream: 'Upstream Mapping',
              pendingPricing: 'Awaiting pricing',
              colSortOrder: 'Sort',
              colEnabled: 'Enabled',
              colArchived: 'Archived',
              colActions: 'Actions',
              archiveModel: 'Archive model',
              restoreModel: 'Restore model',
              archiveFailed: 'Failed to update archive status',
              edit: 'Edit',
              delete: 'Delete',
              globalRetire: 'Retire globally',
              globalRetiring: 'Loading preview…',
              globalRetireFailed: 'Failed to prepare global retirement',
              globalRetireSuccess:
                  'The model was removed from Portal routing and affected new-api channels. Pricing history was preserved.',
              deleteConfirm: (slug: string) => `Are you sure you want to delete the model "${slug}"?`,
              fieldSlug: 'Slug',
              fieldSlugHint: 'Unique identifier, cannot be changed after creation.',
              fieldDisplayName: 'Display Name',
              fieldVendor: 'Vendor',
              fieldModality: 'Type',
              fieldDescription: 'Model Description',
              fieldUpstreamDescription: 'Upstream Description',
              fieldDescriptionHint:
                  'Leave blank to follow the upstream description. Enter text here to customize what customers see.',
              copyUpstreamDescription: 'Copy upstream',
              followUpstreamDescription: 'Follow upstream',
              noUpstreamDescription: 'No upstream description available.',
              fieldContextWindow: 'Context Window',
              fieldContextWindowHint: 'Optional, in tokens.',
              fieldSortOrder: 'Sort Order',
              fieldEnabled: 'Enabled',
              fieldUpstreamMap: 'Upstream Map (JSON)',
              fieldUpstreamMapHint:
                  'Enter an upstream model per tier. The sync preview shows the mapping for each channel so you can select individual entries.',
              cancel: 'Cancel',
              save: 'Save',
              saving: 'Saving...',
              loadFailed: 'Failed to load models',
              saveFailed: 'Failed to save model',
              deleteFailed: 'Failed to delete model',
              invalidJson: 'Upstream Map must be valid JSON',
              none: 'None',
          }
        : {
              sessionExpired: '登录已过期,请重新登录',
              title: '模型管理',
              subtitle: '模型目录 — Portal 管模型，new-api 按渠道权重和优先级路由',
              refresh: '刷新',
              syncDescriptions: '同步上游描述',
              syncingDescriptions: '同步描述中...',
              descriptionsSynced: (count: number, special: number, official: number) =>
                  `已更新 ${count} 条描述。SD 特惠有 ${special} 个规格、SD 官转有 ${official} 个模型匹配到上游原文。`,
              descriptionSourcesUnavailable: (sources: string[]) => `${sources.join('、')}暂时无法读取。`,
              descriptionsSyncFailed: '同步上游描述失败',
              publish: '同步到 new-api',
              publishing: '同步中...',
              publishSuccess: '所选模型映射已同步到 new-api。',
              publishFailed: '模型目录同步失败',
              importCatalog: '从 new-api 导入',
              loading: '加载中...',
              newModel: '+ 新建模型',
              editModel: '编辑模型',
              noModels: '暂无模型',
              noModelsHint: '点击「+ 新建模型」添加到模型目录。',
              noFilteredModels: '没有符合当前查询条件的模型。',
              noFilteredModelsHint: '调整查询条件，或点击「清除」。',
              searchPlaceholder: '搜索名称或 Slug…',
              vendorPlaceholder: '厂商…',
              allModalities: '全部类型',
              modelTypeFilter: '模型分类',
              allModelTypes: '全部模型类型',
              modelTypeVideo: '视频',
              modelTypeImage: '图片',
              modelTypeText: '文本',
              modelTypeAudio: '音频',
              modelTypeEmbedding: '嵌入',
              allStatuses: '全部状态',
              enabledStatus: '启用',
              disabledStatus: '停用',
              showArchived: '显示已归档模型',
              archiveScope: '仅从此管理列表隐藏，不影响客户调用。',
              search: '查询',
              clear: '清除',
              colName: '名称',
              colVendor: '厂商',
              colModality: '类型',
              colUpstream: '上游映射',
              pendingPricing: '待定价',
              colSortOrder: '排序',
              colEnabled: '启用',
              colArchived: '归档',
              colActions: '操作',
              archiveModel: '归档模型',
              restoreModel: '取消归档',
              archiveFailed: '更新归档状态失败',
              edit: '编辑',
              delete: '删除',
              globalRetire: '全局下架',
              globalRetiring: '正在读取影响…',
              globalRetireFailed: '无法准备全局下架预览',
              globalRetireSuccess: '模型已从 Portal 路由和受影响的 new-api 渠道下架，价格历史已保留。',
              deleteConfirm: (slug: string) => `确定要删除模型「${slug}」吗？`,
              fieldSlug: 'Slug',
              fieldSlugHint: '唯一标识,创建后不可修改。',
              fieldDisplayName: '显示名称',
              fieldVendor: '厂商',
              fieldModality: '类型',
              fieldDescription: '模型描述',
              fieldUpstreamDescription: '上游描述',
              fieldDescriptionHint: '留空时跟随上游描述。填写内容后，客户将看到这里的自定义描述。',
              copyUpstreamDescription: '复制上游描述',
              followUpstreamDescription: '跟随上游',
              noUpstreamDescription: '暂无上游描述。',
              fieldContextWindow: '上下文窗口',
              fieldContextWindowHint: '可选,单位 token。',
              fieldSortOrder: '排序',
              fieldEnabled: '启用',
              fieldUpstreamMap: '上游映射(JSON)',
              fieldUpstreamMapHint: '按档次填写上游模型。同步预览会列出该档次各渠道的映射，可逐条选择。',
              cancel: '取消',
              save: '保存',
              saving: '保存中...',
              loadFailed: '加载模型列表失败',
              saveFailed: '保存模型失败',
              deleteFailed: '删除模型失败',
              invalidJson: '上游映射必须是合法的 JSON',
              none: '无',
          };
}

// ── Helpers ──

function upstreamMappings(
    map: Record<string, UpstreamEntry>,
    tenantId: string | null,
    labels: RoutingLabels,
    locale: Locale,
) {
    return Object.entries(map ?? {}).map(([route, entry]) => {
        const tier = labels.tiers[tenantId ?? PLATFORM_TENANT_ID]?.[route];
        const channelName = labels.channels[String(entry.channel_id)]?.name?.trim();
        const channelLabel = locale === 'en' ? 'Channel' : '渠道';
        const channel = channelName ? `${channelName} (#${entry.channel_id})` : `#${entry.channel_id}`;
        return (
            <div key={route}>
                <BillingGroupLabel name={tier?.newapi_group || route} description={tier?.display_name} />
                <div className="mt-1 break-words font-mono">
                    {locale === 'en'
                        ? `${channelLabel}: ${channel} · Upstream model: ${entry.upstream_model}`
                        : `${channelLabel}：${channel} · 上游模型：${entry.upstream_model}`}
                </div>
            </div>
        );
    });
}

const emptyForm: ModelFormData = {
    slug: '',
    display_name: '',
    vendor: '',
    modality: 'chat',
    description_override: '',
    context_window: '',
    sort_order: '0',
    enabled: false,
    upstream_map: DEFAULT_UPSTREAM_MAP,
};

// ── Main Content ──

function ModelsContent() {
    const searchParams = useSearchParams();
    const theme = searchParams.get('theme') === 'dark' ? 'dark' : 'light';
    const uiMode = searchParams.get('ui_mode') || 'standalone';
    const locale = resolveLocale(searchParams.get('lang'));
    const isDark = theme === 'dark';
    const isEmbedded = uiMode === 'embedded';
    const t = getTexts(locale);

    const [models, setModels] = useState<CatalogModel[]>([]);
    const [routingLabels, setRoutingLabels] = useState<RoutingLabels>({ tiers: {}, channels: {} });
    const [total, setTotal] = useState(0);
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(20);
    const [totalPages, setTotalPages] = useState(1);
    const [modelTypeCounts, setModelTypeCounts] = useState<Partial<Record<PlazaModelTypeFilter, number>>>({});
    const [modelTypeTotal, setModelTypeTotal] = useState(0);
    const [queryInput, setQueryInput] = useState('');
    const [vendorInput, setVendorInput] = useState('');
    const [modalityInput, setModalityInput] = useState('');
    const [enabledInput, setEnabledInput] = useState('');
    const [showArchived, setShowArchived] = useState(false);
    const [query, setQuery] = useState('');
    const [vendor, setVendor] = useState('');
    const [modality, setModality] = useState('');
    const [modelType, setModelType] = useState<PlazaModelTypeFilter | ''>('');
    const [enabled, setEnabled] = useState('');
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');

    // Edit / create modal state
    const [editModalOpen, setEditModalOpen] = useState(false);
    const [editingModel, setEditingModel] = useState<CatalogModel | null>(null);
    const [form, setForm] = useState<ModelFormData>(emptyForm);
    const [saving, setSaving] = useState(false);

    const studio = useStudioSettings(models);
    const [syncOpen, setSyncOpen] = useState(false);
    const [publishPreview, setPublishPreview] = useState<ModelPublishPreview | null>(null);
    const [publishLoading, setPublishLoading] = useState(false);
    const [publishApplying, setPublishApplying] = useState(false);
    const [descriptionSyncing, setDescriptionSyncing] = useState(false);
    const [publishError, setPublishError] = useState('');
    const [retirementPreview, setRetirementPreview] = useState<GlobalModelRetirementPreview | null>(null);
    const [retirementLoadingId, setRetirementLoadingId] = useState<string | null>(null);
    const [retirementApplying, setRetirementApplying] = useState(false);
    const [retirementError, setRetirementError] = useState('');
    const [notice, setNotice] = useState('');

    // ── Fetch models ──

    const fetchModels = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            const params = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
            if (query) params.set('q', query);
            if (vendor) params.set('vendor', vendor);
            if (modality) params.set('modality', modality);
            if (modelType) params.set('model_type', modelType);
            if (enabled) params.set('enabled', enabled);
            if (showArchived) params.set('archived', 'all');

            const res = await fetch(`/api/admin/models?${params.toString()}`);
            if (!res.ok) {
                if (res.status === 401) {
                    setError(
                        locale === 'en' ? 'Your session has expired. Please sign in again.' : '登录已过期,请重新登录',
                    );
                    return;
                }
                const data = await res.json().catch(() => ({}));
                setError(data.error || (locale === 'en' ? 'Failed to load models' : '加载模型列表失败'));
                return;
            }
            const data = (await res.json()) as Partial<ModelsResponse>;
            setModels(data.models ?? []);
            setRoutingLabels(data.labels ?? { tiers: {}, channels: {} });
            setTotal(Number(data.total) || 0);
            setModelTypeCounts(data.model_type_counts ?? {});
            setModelTypeTotal(Number(data.model_type_total) || 0);
            setTotalPages(Math.max(1, Number(data.total_pages) || 1));
        } catch {
            setError(locale === 'en' ? 'Failed to load models' : '加载模型列表失败');
        } finally {
            setLoading(false);
        }
    }, [enabled, locale, modality, modelType, page, pageSize, query, showArchived, vendor]);

    useEffect(() => {
        fetchModels();
    }, [fetchModels]);

    const syncDescriptions = async () => {
        setDescriptionSyncing(true);
        setError('');
        setNotice('');
        try {
            const response = await fetch('/api/admin/models/descriptions/sync', {
                method: 'POST',
                credentials: 'same-origin',
            });
            const data = await response.json().catch(() => ({}));
            const unavailable = Array.isArray(data.unavailable) ? data.unavailable : [];
            if (!response.ok) {
                if (response.status === 401) {
                    setError(t.sessionExpired);
                    return;
                }
                setError(
                    unavailable.length
                        ? t.descriptionSourcesUnavailable(unavailable)
                        : data.message || t.descriptionsSyncFailed,
                );
                return;
            }
            await fetchModels();
            const summary = t.descriptionsSynced(data.count, data.specialMatched, data.officialMatched);
            setNotice(unavailable.length ? `${summary} ${t.descriptionSourcesUnavailable(unavailable)}` : summary);
        } catch {
            setError(t.descriptionsSyncFailed);
        } finally {
            setDescriptionSyncing(false);
        }
    };

    const submitSearch = (event: React.FormEvent) => {
        event.preventDefault();
        setPage(1);
        setQuery(queryInput.trim());
        setVendor(vendorInput.trim());
        setModality(modalityInput);
        setEnabled(enabledInput);
    };

    const clearSearch = () => {
        setQueryInput('');
        setVendorInput('');
        setModalityInput('');
        setEnabledInput('');
        setShowArchived(false);
        setPage(1);
        setQuery('');
        setVendor('');
        setModality('');
        setModelType('');
        setEnabled('');
    };

    const hasFilters = Boolean(query || vendor || modality || modelType || enabled || showArchived);

    const modelTypeLabel = (type: PlazaModelTypeFilter) => {
        switch (type) {
            case 'video':
                return t.modelTypeVideo;
            case 'image':
                return t.modelTypeImage;
            case 'text':
                return t.modelTypeText;
            case 'audio':
                return t.modelTypeAudio;
            case 'embedding':
                return t.modelTypeEmbedding;
        }
    };

    const selectModelType = (type: PlazaModelTypeFilter | '') => {
        setPage(1);
        setModelType(type);
    };

    // ── Modal handlers ──

    const openCreateModal = () => {
        setEditingModel(null);
        setForm(emptyForm);
        setEditModalOpen(true);
    };

    const openEditModal = (model: CatalogModel) => {
        setEditingModel(model);
        setForm({
            slug: model.slug,
            display_name: model.display_name,
            vendor: model.vendor,
            modality: model.modality,
            description_override: model.description_override ?? '',
            context_window: model.context_window != null ? String(model.context_window) : '',
            sort_order: String(model.sort_order),
            enabled: model.enabled,
            upstream_map: JSON.stringify(model.upstream_map ?? {}, null, 2),
        });
        setEditModalOpen(true);
    };

    const closeEditModal = () => {
        setEditModalOpen(false);
        setEditingModel(null);
    };

    const handleSave = async () => {
        if (!form.display_name.trim() || !form.vendor.trim()) return;
        if (!editingModel && !form.slug.trim()) return;

        // Parse upstream_map JSON with a friendly error
        let upstreamMap: unknown;
        try {
            upstreamMap = JSON.parse(form.upstream_map);
        } catch {
            setError(t.invalidJson);
            return;
        }

        setSaving(true);
        setError('');

        const ctx = form.context_window.trim();
        const body: Record<string, unknown> = {
            display_name: form.display_name.trim(),
            vendor: form.vendor.trim(),
            modality: form.modality,
            description_override: form.description_override.trim() || null,
            context_window: ctx === '' ? null : parseInt(ctx, 10),
            sort_order: parseInt(form.sort_order, 10) || 0,
            enabled: form.enabled,
            upstream_map: upstreamMap,
        };
        // slug only on create (not editable on PUT)
        if (!editingModel) {
            body.slug = form.slug.trim();
        } else {
            // Unchanged routing data should not trigger topology validation when
            // a model only needs descriptive metadata updated.
            if (form.enabled === editingModel.enabled) delete body.enabled;
            if (JSON.stringify(upstreamMap) === JSON.stringify(editingModel.upstream_map ?? {})) {
                delete body.upstream_map;
            }
        }

        try {
            const url = editingModel ? `/api/admin/models/${editingModel.id}` : '/api/admin/models';
            const method = editingModel ? 'PUT' : 'POST';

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
                setError(data.message || data.error || t.saveFailed);
                return;
            }

            closeEditModal();
            fetchModels();
        } catch {
            setError(t.saveFailed);
        } finally {
            setSaving(false);
        }
    };

    // ── Delete handler ──

    const handleDelete = async (model: CatalogModel) => {
        if (!confirm(t.deleteConfirm(model.slug))) return;
        setError('');
        setNotice('');
        try {
            const res = await fetch(`/api/admin/models/${model.id}`, {
                method: 'DELETE',
                credentials: 'same-origin',
            });
            if (!res.ok) {
                if (res.status === 401) {
                    setError(t.sessionExpired);
                    return;
                }
                const data = await res.json().catch(() => ({}));
                setError(data.message || data.error || t.deleteFailed);
                return;
            }
            fetchModels();
        } catch {
            setError(t.deleteFailed);
        }
    };

    // ── Toggle enabled ──

    const handleToggleEnabled = async (model: CatalogModel) => {
        setError('');
        try {
            const res = await fetch(`/api/admin/models/${model.id}`, {
                method: 'PUT',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: !model.enabled }),
            });
            if (!res.ok) {
                if (res.status === 401) {
                    setError(t.sessionExpired);
                    return;
                }
                const data = await res.json().catch(() => ({}));
                setError(data.message || data.error || t.saveFailed);
                return;
            }
            fetchModels();
        } catch {
            setError(t.saveFailed);
        }
    };

    const handleToggleArchived = async (model: CatalogModel) => {
        setError('');
        try {
            const res = await fetch(`/api/admin/models/${model.id}`, {
                method: 'PUT',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ archived: !model.archived }),
            });
            if (!res.ok) {
                if (res.status === 401) {
                    setError(t.sessionExpired);
                    return;
                }
                const data = await res.json().catch(() => ({}));
                setError(data.message || data.error || t.archiveFailed);
                return;
            }
            fetchModels();
        } catch {
            setError(t.archiveFailed);
        }
    };

    const previewGlobalRetirement = async (model: CatalogModel) => {
        setRetirementLoadingId(model.id);
        setRetirementError('');
        setError('');
        setNotice('');
        try {
            const response = await fetch(`/api/admin/models/${model.id}/global-retire`, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: '{}',
            });
            const data = (await response.json().catch(() => ({}))) as {
                preview?: GlobalModelRetirementPreview;
                message?: string;
                error?: string;
            };
            if (!response.ok || !data.preview) {
                const message = data.message || data.error || t.globalRetireFailed;
                if (retirementPreview?.model.id === model.id) setRetirementError(message);
                else setError(message);
                return;
            }
            setRetirementPreview(data.preview);
        } catch {
            if (retirementPreview?.model.id === model.id) setRetirementError(t.globalRetireFailed);
            else setError(t.globalRetireFailed);
        } finally {
            setRetirementLoadingId(null);
        }
    };

    const applyGlobalRetirement = async (previewToken: string) => {
        if (!retirementPreview || retirementApplying || retirementPreview.blockers.length > 0) return;
        setRetirementApplying(true);
        setRetirementError('');
        try {
            const response = await fetch(`/api/admin/models/${retirementPreview.model.id}/global-retire?dryRun=false`, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ preview_token: previewToken }),
            });
            const data = (await response.json().catch(() => ({}))) as { message?: string; error?: string };
            if (!response.ok) {
                setRetirementError(data.message || data.error || t.globalRetireFailed);
                return;
            }
            setRetirementPreview(null);
            setRetirementError('');
            setNotice(t.globalRetireSuccess);
            await fetchModels();
        } catch {
            setRetirementError(t.globalRetireFailed);
        } finally {
            setRetirementApplying(false);
        }
    };

    const previewPublish = async () => {
        setPublishLoading(true);
        setError('');
        setPublishError('');
        setNotice('');
        try {
            const res = await fetch('/api/admin/model-publish', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: '{}',
            });
            const data = (await res.json().catch(() => ({}))) as {
                preview?: ModelPublishPreview;
                message?: string;
                error?: string;
            };
            if (!res.ok || !data.preview) {
                setError(data.message || data.error || t.publishFailed);
                return;
            }
            setPublishPreview(data.preview);
        } catch {
            setError(t.publishFailed);
        } finally {
            setPublishLoading(false);
        }
    };

    const applyPublish = async (selections: ModelPublishSelection[]) => {
        if (!publishPreview || publishPreview.blocked?.length || publishApplying || selections.length === 0) return;
        setPublishApplying(true);
        setPublishError('');
        try {
            const res = await fetch('/api/admin/model-publish?dryRun=false', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ preview_token: publishPreview.preview_token, selections }),
            });
            const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
            if (!res.ok) {
                setPublishError(data.message || data.error || t.publishFailed);
                return;
            }
            setPublishPreview(null);
            setError('');
            setNotice(t.publishSuccess);
            await fetchModels();
        } catch {
            setPublishError(t.publishFailed);
        } finally {
            setPublishApplying(false);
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
        'w-full rounded-lg border px-3 py-2 text-sm cursor-not-allowed',
        isDark ? 'border-slate-700 bg-slate-800 text-slate-400' : 'border-slate-200 bg-slate-100 text-slate-500',
    ].join(' ');

    const labelCls = ['block text-sm font-medium mb-1', isDark ? 'text-slate-300' : 'text-slate-700'].join(' ');

    // ── Render ──

    return (
        <PayPageLayout
            isDark={isDark}
            isEmbedded={isEmbedded}
            maxWidth="full"
            title={t.title}
            subtitle={t.subtitle}
            locale={locale}
            actions={
                <button type="button" onClick={fetchModels} className={btnBase}>
                    {t.refresh}
                </button>
            }
        >
            {/* Error banner */}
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
            {notice && (
                <div
                    className={`mb-4 rounded-lg border p-3 text-sm ${isDark ? 'border-emerald-800 bg-emerald-950/50 text-emerald-300' : 'border-emerald-200 bg-emerald-50 text-emerald-700'}`}
                >
                    {notice}
                    <button onClick={() => setNotice('')} className="ml-2 opacity-60 hover:opacity-100" type="button">
                        ✕
                    </button>
                </div>
            )}

            {/* Query conditions and action buttons */}
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <form onSubmit={submitSearch} className="flex flex-wrap items-center gap-2">
                    <input
                        type="text"
                        value={queryInput}
                        onChange={(event) => setQueryInput(event.target.value)}
                        placeholder={t.searchPlaceholder}
                        className={[
                            'rounded-lg border px-3 py-1.5 text-xs',
                            isDark
                                ? 'border-slate-600 bg-slate-800 text-slate-200 placeholder:text-slate-500'
                                : 'border-slate-300 bg-white text-slate-800 placeholder:text-slate-400',
                        ].join(' ')}
                    />
                    <input
                        type="text"
                        value={vendorInput}
                        onChange={(event) => setVendorInput(event.target.value)}
                        placeholder={t.vendorPlaceholder}
                        className={[
                            'w-28 rounded-lg border px-3 py-1.5 text-xs',
                            isDark
                                ? 'border-slate-600 bg-slate-800 text-slate-200 placeholder:text-slate-500'
                                : 'border-slate-300 bg-white text-slate-800 placeholder:text-slate-400',
                        ].join(' ')}
                    />
                    <select
                        value={modalityInput}
                        onChange={(event) => setModalityInput(event.target.value)}
                        className={[
                            'rounded-lg border px-3 py-1.5 text-xs',
                            isDark
                                ? 'border-slate-600 bg-slate-800 text-slate-200'
                                : 'border-slate-300 bg-white text-slate-800',
                        ].join(' ')}
                    >
                        <option value="">{t.allModalities}</option>
                        {MODALITIES.map((item) => (
                            <option key={item} value={item}>
                                {item}
                            </option>
                        ))}
                    </select>
                    <select
                        value={enabledInput}
                        onChange={(event) => setEnabledInput(event.target.value)}
                        className={[
                            'rounded-lg border px-3 py-1.5 text-xs',
                            isDark
                                ? 'border-slate-600 bg-slate-800 text-slate-200'
                                : 'border-slate-300 bg-white text-slate-800',
                        ].join(' ')}
                    >
                        <option value="">{t.allStatuses}</option>
                        <option value="true">{t.enabledStatus}</option>
                        <option value="false">{t.disabledStatus}</option>
                    </select>
                    <label
                        className={`inline-flex items-center gap-1.5 px-1 text-xs ${isDark ? 'text-slate-300' : 'text-slate-700'}`}
                    >
                        <input
                            type="checkbox"
                            checked={showArchived}
                            onChange={(event) => {
                                setPage(1);
                                setShowArchived(event.target.checked);
                            }}
                            className="accent-emerald-500"
                        />
                        {t.showArchived}
                    </label>
                    <span className={`text-[11px] ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                        {t.archiveScope}
                    </span>
                    <button
                        type="submit"
                        className="rounded-lg border border-emerald-500 bg-emerald-500 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-emerald-600"
                    >
                        {t.search}
                    </button>
                    {hasFilters && (
                        <button type="button" onClick={clearSearch} className={btnBase}>
                            {t.clear}
                        </button>
                    )}
                </form>

                <div className="flex flex-wrap gap-2">
                    <button
                        type="button"
                        onClick={syncDescriptions}
                        disabled={descriptionSyncing}
                        className={`${btnBase} disabled:cursor-not-allowed disabled:opacity-50`}
                    >
                        {descriptionSyncing ? t.syncingDescriptions : t.syncDescriptions}
                    </button>
                    <button type="button" onClick={() => setSyncOpen(true)} className={btnBase}>
                        {t.importCatalog}
                    </button>
                    <button
                        type="button"
                        onClick={previewPublish}
                        disabled={publishLoading}
                        className="inline-flex items-center rounded-lg border border-indigo-500 bg-indigo-500 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-indigo-600 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                        {publishLoading ? t.publishing : t.publish}
                    </button>
                    <button
                        type="button"
                        onClick={openCreateModal}
                        className="inline-flex items-center rounded-lg border border-emerald-500 bg-emerald-500 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-emerald-600"
                    >
                        {t.newModel}
                    </button>
                </div>
            </div>

            {(modelTypeTotal > 0 || modelType) && (
                <section
                    aria-label={t.modelTypeFilter}
                    className={`mb-4 rounded-xl border px-4 py-3 ${isDark ? 'border-slate-700 bg-slate-800/50' : 'border-slate-200 bg-white'}`}
                >
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
                        <span
                            className={`shrink-0 pt-2 text-sm font-medium sm:w-28 ${isDark ? 'text-slate-300' : 'text-slate-600'}`}
                        >
                            {t.modelTypeFilter}
                        </span>
                        <div className="flex flex-1 flex-wrap gap-2" role="group" aria-label={t.modelTypeFilter}>
                            <button
                                type="button"
                                aria-pressed={!modelType}
                                onClick={() => selectModelType('')}
                                className={[
                                    'inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-full border px-3 text-sm transition-colors',
                                    !modelType
                                        ? isDark
                                            ? 'border-emerald-500 bg-emerald-500 text-white'
                                            : 'border-slate-900 bg-slate-900 text-white'
                                        : isDark
                                          ? 'border-slate-600 bg-slate-800 text-slate-200 hover:border-slate-400'
                                          : 'border-slate-200 bg-white text-slate-700 hover:border-slate-400',
                                ].join(' ')}
                            >
                                <span>{t.allModelTypes}</span>
                                <span
                                    className={
                                        !modelType ? 'text-white/70' : isDark ? 'text-slate-400' : 'text-slate-500'
                                    }
                                >
                                    {modelTypeTotal}
                                </span>
                            </button>
                            {PLAZA_MODEL_TYPE_FILTERS.filter(
                                (type) => (modelTypeCounts[type] ?? 0) > 0 || modelType === type,
                            ).map((type) => {
                                const selected = modelType === type;
                                return (
                                    <button
                                        key={type}
                                        type="button"
                                        aria-pressed={selected}
                                        onClick={() => selectModelType(type)}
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
                                        <span>{modelTypeLabel(type)}</span>
                                        <span
                                            className={
                                                selected
                                                    ? 'text-white/70'
                                                    : isDark
                                                      ? 'text-slate-400'
                                                      : 'text-slate-500'
                                            }
                                        >
                                            {modelTypeCounts[type] ?? 0}
                                        </span>
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                </section>
            )}

            {/* Model table */}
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
                ) : models.length === 0 ? (
                    <div className={`py-12 text-center ${isDark ? 'text-slate-400' : 'text-gray-500'}`}>
                        <p className="text-base font-medium">{hasFilters ? t.noFilteredModels : t.noModels}</p>
                        <p className="mt-1 text-sm opacity-70">
                            {hasFilters ? t.noFilteredModelsHint : t.noModelsHint}
                        </p>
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
                                <th className="px-4 py-3 text-left font-medium">{t.colName}</th>
                                <th className="px-4 py-3 text-left font-medium">{t.colVendor}</th>
                                <th className="px-4 py-3 text-left font-medium">{t.colModality}</th>
                                <th className="px-4 py-3 text-left font-medium">
                                    {locale === 'en' ? 'Studio' : '创作台'}
                                </th>
                                <th className="px-4 py-3 text-left font-medium">{t.colUpstream}</th>
                                <th className="px-4 py-3 text-center font-medium">{t.colSortOrder}</th>
                                <th className="px-4 py-3 text-center font-medium">{t.colEnabled}</th>
                                <th className="px-4 py-3 text-center font-medium">{t.colArchived}</th>
                                <th className="px-4 py-3 text-right font-medium">{t.colActions}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {models.map((model) => {
                                const mappings = upstreamMappings(
                                    model.upstream_map,
                                    model.tenant_id,
                                    routingLabels,
                                    locale,
                                );
                                const pendingMappings = upstreamMappings(
                                    model.pending_upstream_map ?? {},
                                    model.tenant_id,
                                    routingLabels,
                                    locale,
                                );
                                return (
                                    <tr
                                        key={model.id}
                                        className={[
                                            'border-b transition-colors',
                                            isDark
                                                ? 'border-slate-700/50 hover:bg-slate-700/30'
                                                : 'border-slate-100 hover:bg-slate-50',
                                        ].join(' ')}
                                    >
                                        <td
                                            className={`px-4 py-3 font-medium ${isDark ? 'text-slate-100' : 'text-slate-900'}`}
                                        >
                                            <div>{model.display_name}</div>
                                            <div
                                                className={`font-mono text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}
                                            >
                                                {model.slug}
                                            </div>
                                        </td>
                                        <td className={`px-4 py-3 ${isDark ? 'text-slate-300' : 'text-slate-700'}`}>
                                            {model.vendor}
                                        </td>
                                        <td className="px-4 py-3">
                                            <span
                                                className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${isDark ? 'bg-slate-700 text-slate-300' : 'bg-slate-100 text-slate-600'}`}
                                            >
                                                {model.modality}
                                            </span>
                                        </td>
                                        <td className="px-4 py-3">
                                            {model.tenant_id === PLATFORM_TENANT_ID ? (
                                                <StudioCell settings={studio} slug={model.slug} en={locale === 'en'} />
                                            ) : (
                                                '—'
                                            )}
                                        </td>
                                        <td
                                            className={`px-4 py-3 text-xs ${isDark ? 'text-slate-300' : 'text-slate-700'}`}
                                        >
                                            {mappings.length || pendingMappings.length ? (
                                                <div className="space-y-2">
                                                    {mappings}
                                                    {pendingMappings.length > 0 && (
                                                        <div className="space-y-2 rounded-md border border-amber-500/30 p-2">
                                                            <div
                                                                className={isDark ? 'text-amber-300' : 'text-amber-700'}
                                                            >
                                                                {t.pendingPricing}
                                                            </div>
                                                            {pendingMappings}
                                                        </div>
                                                    )}
                                                </div>
                                            ) : (
                                                <span className={isDark ? 'text-slate-600' : 'text-slate-300'}>
                                                    {t.none}
                                                </span>
                                            )}
                                        </td>
                                        <td
                                            className={`px-4 py-3 text-center ${isDark ? 'text-slate-400' : 'text-slate-500'}`}
                                        >
                                            {model.sort_order}
                                        </td>
                                        <td className="px-4 py-3 text-center">
                                            <button
                                                type="button"
                                                disabled={model.pricing_draft}
                                                onClick={() => handleToggleEnabled(model)}
                                                className={[
                                                    'relative inline-flex h-5 w-9 items-center rounded-full transition-colors',
                                                    model.pricing_draft ? 'cursor-not-allowed opacity-50' : '',
                                                    model.enabled
                                                        ? 'bg-emerald-500'
                                                        : isDark
                                                          ? 'bg-slate-600'
                                                          : 'bg-slate-300',
                                                ].join(' ')}
                                                aria-pressed={model.enabled}
                                            >
                                                <span
                                                    className={[
                                                        'inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform',
                                                        model.enabled ? 'translate-x-4.5' : 'translate-x-0.5',
                                                    ].join(' ')}
                                                />
                                            </button>
                                            {model.pricing_draft && (
                                                <p className="mt-1 text-xs text-amber-600 dark:text-amber-300">
                                                    {t.pendingPricing}
                                                </p>
                                            )}
                                        </td>
                                        <td className="px-4 py-3 text-center">
                                            <input
                                                type="checkbox"
                                                checked={model.archived}
                                                onChange={() => handleToggleArchived(model)}
                                                aria-label={`${model.archived ? t.restoreModel : t.archiveModel}: ${model.display_name}`}
                                                className="accent-amber-500"
                                            />
                                        </td>
                                        <td className="px-4 py-3 text-right">
                                            <div className="inline-flex gap-1">
                                                <button
                                                    type="button"
                                                    onClick={() => openEditModal(model)}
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
                                                    onClick={() => handleDelete(model)}
                                                    className={[
                                                        'rounded-md px-2 py-1 text-xs font-medium transition-colors',
                                                        isDark
                                                            ? 'text-red-400 hover:bg-red-500/20'
                                                            : 'text-red-600 hover:bg-red-50',
                                                    ].join(' ')}
                                                >
                                                    {t.delete}
                                                </button>
                                                {model.tenant_id === PLATFORM_TENANT_ID && (
                                                    <button
                                                        type="button"
                                                        disabled={retirementLoadingId === model.id}
                                                        onClick={() => void previewGlobalRetirement(model)}
                                                        className={[
                                                            'rounded-md px-2 py-1 text-xs font-medium transition-colors disabled:cursor-wait disabled:opacity-50',
                                                            isDark
                                                                ? 'text-orange-300 hover:bg-orange-500/20'
                                                                : 'text-orange-700 hover:bg-orange-50',
                                                        ].join(' ')}
                                                    >
                                                        {retirementLoadingId === model.id
                                                            ? t.globalRetiring
                                                            : t.globalRetire}
                                                    </button>
                                                )}
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
            </div>

            {!loading && total > 0 && (
                <PaginationBar
                    page={page}
                    totalPages={totalPages}
                    total={total}
                    pageSize={pageSize}
                    loading={loading}
                    onPageChange={setPage}
                    onPageSizeChange={(size) => {
                        setPageSize(size);
                        setPage(1);
                    }}
                    locale={locale}
                    isDark={isDark}
                />
            )}

            {publishPreview && (
                <ModelPublishDialog
                    key={publishPreview.preview_token}
                    preview={publishPreview}
                    locale={locale}
                    isDark={isDark}
                    applying={publishApplying}
                    error={publishError}
                    onCancel={() => setPublishPreview(null)}
                    onConfirm={applyPublish}
                />
            )}

            {retirementPreview && (
                <GlobalModelRetirementDialog
                    key={retirementPreview.preview_token}
                    preview={retirementPreview}
                    locale={locale}
                    isDark={isDark}
                    applying={retirementApplying}
                    refreshing={retirementLoadingId === retirementPreview.model.id}
                    error={retirementError}
                    onCancel={() => setRetirementPreview(null)}
                    onRefresh={() => {
                        const model = models.find((item) => item.id === retirementPreview.model.id);
                        if (model) void previewGlobalRetirement(model);
                    }}
                    onConfirm={(previewToken) => void applyGlobalRetirement(previewToken)}
                />
            )}

            {/* ── Edit / Create Modal ── */}
            {editModalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
                    <div
                        className={[
                            'relative w-full max-w-lg overflow-y-auto rounded-2xl border p-6 shadow-2xl',
                            isDark ? 'border-slate-700 bg-slate-800' : 'border-slate-200 bg-white',
                        ].join(' ')}
                        style={{ maxHeight: '90vh' }}
                    >
                        <h2 className={`mb-5 text-lg font-semibold ${isDark ? 'text-slate-100' : 'text-slate-900'}`}>
                            {editingModel ? t.editModel : t.newModel}
                        </h2>

                        <div className="space-y-4">
                            {/* Slug */}
                            <div>
                                <label className={labelCls}>{t.fieldSlug}</label>
                                <input
                                    type="text"
                                    value={form.slug}
                                    onChange={(e) => setForm({ ...form, slug: e.target.value })}
                                    className={editingModel ? readonlyInputCls : [inputCls, 'font-mono'].join(' ')}
                                    readOnly={!!editingModel}
                                    placeholder="gpt-5.4"
                                    required={!editingModel}
                                />
                                <p className={`mt-1 text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                    {t.fieldSlugHint}
                                </p>
                            </div>

                            {/* Display Name */}
                            <div>
                                <label className={labelCls}>{t.fieldDisplayName}</label>
                                <input
                                    type="text"
                                    value={form.display_name}
                                    onChange={(e) => setForm({ ...form, display_name: e.target.value })}
                                    className={inputCls}
                                    required
                                />
                            </div>

                            {/* Vendor */}
                            <div>
                                <label className={labelCls}>{t.fieldVendor}</label>
                                <input
                                    type="text"
                                    value={form.vendor}
                                    onChange={(e) => setForm({ ...form, vendor: e.target.value })}
                                    className={inputCls}
                                    placeholder="openai"
                                    required
                                />
                            </div>

                            {/* Modality */}
                            <div>
                                <label className={labelCls}>{t.fieldModality}</label>
                                <select
                                    value={form.modality}
                                    onChange={(e) => setForm({ ...form, modality: e.target.value as Modality })}
                                    className={inputCls}
                                >
                                    {MODALITIES.map((m) => (
                                        <option key={m} value={m}>
                                            {m}
                                        </option>
                                    ))}
                                </select>
                            </div>

                            {/* Model Description */}
                            <div className="space-y-3">
                                <div>
                                    <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                                        <label htmlFor="model-description-override" className={labelCls}>
                                            {t.fieldDescription}
                                        </label>
                                        <div className="flex gap-2 text-xs">
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    setForm({
                                                        ...form,
                                                        description_override: editingModel?.upstream_description ?? '',
                                                    })
                                                }
                                                disabled={!editingModel?.upstream_description?.trim()}
                                                className={`rounded px-2 py-1 ${isDark ? 'text-emerald-300 hover:bg-slate-700' : 'text-emerald-700 hover:bg-emerald-50'} disabled:cursor-not-allowed disabled:opacity-50`}
                                            >
                                                {t.copyUpstreamDescription}
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setForm({ ...form, description_override: '' })}
                                                className={`rounded px-2 py-1 ${isDark ? 'text-slate-300 hover:bg-slate-700' : 'text-slate-600 hover:bg-slate-100'}`}
                                            >
                                                {t.followUpstreamDescription}
                                            </button>
                                        </div>
                                    </div>
                                    <textarea
                                        id="model-description-override"
                                        value={form.description_override}
                                        onChange={(e) => setForm({ ...form, description_override: e.target.value })}
                                        rows={4}
                                        maxLength={10_000}
                                        className={inputCls}
                                        aria-describedby="model-description-hint"
                                    />
                                    <p
                                        id="model-description-hint"
                                        className={`mt-1 text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}
                                    >
                                        {t.fieldDescriptionHint}
                                    </p>
                                </div>
                                <div>
                                    <p className={`${labelCls} mb-1`}>{t.fieldUpstreamDescription}</p>
                                    <div
                                        className={[
                                            'max-h-36 overflow-y-auto rounded-lg border px-3 py-2 text-sm whitespace-pre-wrap',
                                            isDark
                                                ? 'border-slate-700 bg-slate-900/50 text-slate-300'
                                                : 'border-slate-200 bg-slate-50 text-slate-600',
                                        ].join(' ')}
                                    >
                                        {editingModel?.upstream_description || t.noUpstreamDescription}
                                    </div>
                                </div>
                            </div>

                            {/* Context Window */}
                            <div>
                                <label className={labelCls}>{t.fieldContextWindow}</label>
                                <input
                                    type="number"
                                    min="0"
                                    value={form.context_window}
                                    onChange={(e) => setForm({ ...form, context_window: e.target.value })}
                                    className={inputCls}
                                    placeholder={locale === 'en' ? 'Optional' : '可选'}
                                />
                                <p className={`mt-1 text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                    {t.fieldContextWindowHint}
                                </p>
                            </div>

                            {/* Sort Order */}
                            <div>
                                <label className={labelCls}>{t.fieldSortOrder}</label>
                                <input
                                    type="number"
                                    value={form.sort_order}
                                    onChange={(e) => setForm({ ...form, sort_order: e.target.value })}
                                    className={inputCls}
                                />
                            </div>

                            {/* Upstream Map (JSON) */}
                            <div>
                                <label className={labelCls}>{t.fieldUpstreamMap}</label>
                                <textarea
                                    value={form.upstream_map}
                                    onChange={(e) => setForm({ ...form, upstream_map: e.target.value })}
                                    rows={6}
                                    className={[inputCls, 'font-mono text-xs'].join(' ')}
                                    spellCheck={false}
                                />
                                <p className={`mt-1 text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                    {t.fieldUpstreamMapHint}
                                </p>
                            </div>

                            {/* Enabled */}
                            <div className="flex items-center gap-3">
                                <button
                                    type="button"
                                    disabled={editingModel?.pricing_draft}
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
                                disabled={
                                    saving ||
                                    !form.display_name.trim() ||
                                    !form.vendor.trim() ||
                                    (!editingModel && !form.slug.trim())
                                }
                                className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-600 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {saving ? t.saving : t.save}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {studio.current && (
                <StudioDialog entry={studio.current} settings={studio} dark={isDark} en={locale === 'en'} />
            )}
            {syncOpen && (
                <NewApiSyncDialog
                    locale={locale}
                    isDark={isDark}
                    onClose={() => setSyncOpen(false)}
                    onComplete={() => void fetchModels()}
                />
            )}
        </PayPageLayout>
    );
}

function ModelsPageFallback() {
    const searchParams = useSearchParams();
    const locale = resolveLocale(searchParams.get('lang'));

    return (
        <div className="flex min-h-screen items-center justify-center">
            <div className="text-slate-500">{locale === 'en' ? 'Loading...' : '加载中...'}</div>
        </div>
    );
}

export default function ModelsPage() {
    return (
        <Suspense fallback={<ModelsPageFallback />}>
            <ModelsContent />
        </Suspense>
    );
}
