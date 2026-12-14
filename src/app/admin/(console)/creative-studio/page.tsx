'use client';

import { Suspense, useCallback, useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import PayPageLayout from '@/components/PayPageLayout';
import { resolveLocale } from '@/lib/locale';

type Policy = {
    enabled: boolean;
    storage_quota_bytes: string;
    storage_mode: 'local' | 'object';
    object_storage_budget_bytes: string;
    cpu_millis: number;
    memory_bytes: string;
    max_running: number;
    disk_reserve_bytes: string;
    idle_timeout_seconds: number;
    heartbeat_timeout_seconds: number;
    updated_at: string;
};

type WorkerNode = {
    id: string;
    name: string;
    state: string;
    image_revision: string;
    shared_runtime: boolean;
    cpu_millis: number;
    memory_bytes: string;
    disk_bytes: string;
    storage_mode: 'local' | 'object';
    available_cpu_millis: number;
    available_memory_bytes: string;
    available_disk_bytes: string;
    object_budget: null | {
        accountedBytes: string;
        observedBytes: string;
        pendingBytes: string;
        inventoryBytes: string;
        budgetBytes: string;
        warning: boolean;
        inventoryAt: string;
    };
    max_running: number;
    heartbeat_at: string | null;
    _count: { workspaces: number };
};

type Workspace = {
    id: string;
    node_id: string | null;
    state: string;
    last_error_code: string | null;
    storage_quota_bytes: string;
    storage_used_bytes: string;
    storage_mode: 'local' | 'object';
    cache_present: boolean;
    shared_revision: number | null;
    object_stored_bytes: string | null;
    last_activity_at: string | null;
};

type Account = {
    id: string;
    email: string;
    role: string;
    status: string;
    toonflow_disabled: boolean;
    tenant: { brand_name: string } | null;
    workspace: Workspace | null;
};

type Data = {
    policy: Policy | null;
    nodes: WorkerNode[];
    accounts: Account[];
    total: number;
    page: number;
    objectStorage: { reservedBytes: string; committedBytes: string };
};

const policyFields = [
    ['storage_quota_bytes', '每个新工作台免费存储（字节）', 'Free storage per new workspace (bytes)', 'bytes'],
    ['cpu_millis', '每实例 CPU（毫核）', 'CPU per instance (millicores)', 'integer'],
    ['memory_bytes', '每实例内存（字节）', 'Memory per instance (bytes)', 'bytes'],
    ['max_running', '全局运行实例上限（0 = 动态）', 'Global instance limit (0 = dynamic)', 'integer'],
    ['disk_reserve_bytes', '节点保留磁盘（字节）', 'Disk reserve per node (bytes)', 'bytes'],
    ['idle_timeout_seconds', '空闲回收（秒）', 'Idle timeout (seconds)', 'integer'],
    ['heartbeat_timeout_seconds', '心跳超时（秒）', 'Heartbeat timeout (seconds)', 'integer'],
] as const;

const nodeFields = [
    ['name', '节点名称', 'Node name', 'text'],
    ['private_origin', '已登记的私有 HTTPS 地址', 'Approved private HTTPS origin', 'text'],
    ['image_revision', '镜像集成 SHA', 'Image integration SHA', 'text'],
    ['cpu_millis', 'CPU 容量（毫核）', 'CPU capacity (millicores)', 'integer'],
    ['memory_bytes', '内存容量（字节）', 'Memory capacity (bytes)', 'bytes'],
    ['disk_bytes', '磁盘容量（字节）', 'Disk capacity (bytes)', 'bytes'],
    ['max_running', '运行实例上限（0 = 动态）', 'Running instance limit (0 = dynamic)', 'integer'],
] as const;

function gibibytes(bytes: string) {
    return `${(Number(bytes) / 1073741824).toLocaleString(undefined, { maximumFractionDigits: 2 })} GiB`;
}

function StudioAdminContent() {
    const searchParams = useSearchParams();
    const locale = resolveLocale(searchParams.get('lang'));
    const en = locale === 'en';
    const isDark = searchParams.get('theme') === 'dark';
    const isEmbedded = searchParams.get('ui_mode') === 'embedded';
    const [data, setData] = useState<Data | null>(null);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [page, setPage] = useState(1);
    const [search, setSearch] = useState('');
    const [query, setQuery] = useState('');
    const [registeredNode, setRegisteredNode] = useState<{ id: string; bearer: string } | null>(null);

    const refresh = useCallback(async () => {
        try {
            const response = await fetch(`/api/admin/creative-studio?page=${page}&q=${encodeURIComponent(query)}`, {
                cache: 'no-store',
            });
            if (!response.ok) throw new Error(response.status === 401 ? 'unauthorized' : 'load_failed');
            setData(await response.json());
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : 'load_failed');
        } finally {
            setLoading(false);
        }
    }, [page, query]);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    async function update(body: Record<string, unknown>) {
        setSaving(true);
        setError('');
        try {
            const response = await fetch('/api/admin/creative-studio', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'update_failed');
            if (body.action === 'register') setRegisteredNode(result.registeredNode);
            await refresh();
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : 'update_failed');
        } finally {
            setSaving(false);
        }
    }

    function savePolicy(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const values = Object.fromEntries(
            policyFields.map(([field, , , type]) => [
                field,
                type === 'integer' ? Number(form.get(field)) : String(form.get(field)),
            ]),
        );
        void update({
            action: 'policy',
            enabled: form.get('enabled') === 'on',
            storage_mode: form.get('storage_mode'),
            object_storage_budget_bytes: String(form.get('object_storage_budget_bytes')),
            ...values,
        });
    }

    function registerNode(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const values = Object.fromEntries(
            nodeFields.map(([field, , , type]) => [
                field,
                type === 'integer' ? Number(form.get(field)) : String(form.get(field)),
            ]),
        );
        const shared = form.get('storage_mode') === 'shared';
        void update({
            action: 'register',
            storage_mode: shared ? 'object' : form.get('storage_mode'),
            shared_runtime: shared,
            ...values,
        });
    }

    const card = `rounded-xl border p-5 ${isDark ? 'border-slate-700 bg-slate-900 text-slate-100' : 'border-slate-200 bg-white text-slate-900'}`;
    const input = `w-full min-w-0 rounded-lg border px-3 py-2 text-sm ${isDark ? 'border-slate-600 bg-slate-800' : 'border-slate-300 bg-white'}`;
    const button = `rounded-lg border px-3 py-2 text-sm font-medium disabled:opacity-50 ${isDark ? 'border-slate-600 hover:bg-slate-800' : 'border-slate-300 hover:bg-slate-100'}`;
    const primary =
        'rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50';
    const muted = isDark ? 'text-slate-400' : 'text-slate-500';
    const divider = isDark ? 'divide-slate-700' : 'divide-slate-200';
    const states: Record<string, string> = en
        ? {
              pending: 'Pending',
              waiting: 'Waiting',
              starting: 'Starting',
              ready: 'Running',
              stopping: 'Stopping',
              stopped: 'Stopped',
              failed: 'Failed',
              migrating: 'Maintaining',
              active: 'Active',
              draining: 'Draining',
              disabled: 'Disabled',
              offline: 'Offline',
          }
        : {
              pending: '待分配',
              waiting: '等待容量',
              starting: '启动中',
              ready: '运行中',
              stopping: '停止中',
              stopped: '已停止',
              failed: '失败',
              migrating: '维护中',
              active: '可分配',
              draining: '维护中',
              disabled: '已停用',
              offline: '离线',
          };
    const errors: Record<string, string> = en
        ? {
              unauthorized: 'This page requires a superadmin account.',
              invalid_input: 'Check the configuration values.',
              insufficient_capacity: 'The selected node has insufficient capacity.',
              object_storage_capacity: 'Object storage quota budget is insufficient.',
              invalid_storage_policy: 'Check the object storage quota budget.',
              node_has_active_workspaces: 'This node still has active workspaces or unfinished operations.',
              quota_shrink_unsupported: 'Storage quotas can only be increased.',
              unapproved_worker_origin: 'The origin is absent from the managed node allowlist.',
          }
        : {
              unauthorized: '需要超级管理员权限。',
              invalid_input: '请检查配置值。',
              insufficient_capacity: '节点容量不足。',
              object_storage_capacity: '对象存储总额度不足。',
              invalid_storage_policy: '请检查对象存储总额度。',
              node_has_active_workspaces: '节点仍有运行工作台或未完成操作。',
              quota_shrink_unsupported: '存储额度只能扩大。',
              unapproved_worker_origin: '节点地址不在已配置的受管节点清单中。',
          };

    return (
        <PayPageLayout
            isDark={isDark}
            isEmbedded={isEmbedded}
            locale={locale}
            title={en ? 'Creative Studio' : '创作台管理'}
            subtitle={en ? 'Resource policy, worker nodes and account access' : '资源政策、节点容量与账号权限'}
            actions={
                <button
                    className={button}
                    disabled={loading || saving}
                    onClick={() => {
                        setError('');
                        setLoading(true);
                        void refresh();
                    }}
                >
                    {en ? 'Refresh' : '刷新'}
                </button>
            }
        >
            {error && (
                <div role="alert" className="mb-4 rounded-lg border border-red-400 p-3 text-sm text-red-500">
                    {errors[error] ?? (en ? `Operation failed (${error})` : `操作失败（${error}）`)}
                </div>
            )}
            {loading && !data ? (
                <p className={`p-6 ${muted}`}>{en ? 'Loading…' : '加载中…'}</p>
            ) : (
                data && (
                    <div className="space-y-5">
                        <section className={card}>
                            <h2 className="text-lg font-semibold">{en ? 'Global resource policy' : '全局资源政策'}</h2>
                            <p className={`mt-1 text-sm ${muted}`}>
                                {en
                                    ? 'Configure quotas from measured server capacity. 1 GiB = 1,073,741,824 bytes.'
                                    : '按服务器实测资源设置，1 GiB = 1,073,741,824 字节。'}
                            </p>
                            <form
                                key={data.policy?.updated_at ?? 'unconfigured'}
                                onSubmit={savePolicy}
                                className="mt-4 space-y-4"
                            >
                                <label className="flex items-center gap-2 text-sm">
                                    <input
                                        type="checkbox"
                                        name="enabled"
                                        defaultChecked={data.policy?.enabled ?? false}
                                    />
                                    {en ? 'Automatic workspace allocation enabled' : '启用工作台自动分配'}
                                </label>
                                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                                    <label className="space-y-1 text-sm">
                                        <span className="block">
                                            {en ? 'New workspace storage' : '新工作台存储方式'}
                                        </span>
                                        <select
                                            name="storage_mode"
                                            className={input}
                                            defaultValue={data.policy?.storage_mode ?? 'local'}
                                        >
                                            <option value="local">
                                                {en ? 'Local persistent disk' : '本地持久磁盘'}
                                            </option>
                                            <option value="object">
                                                {en ? 'Object storage and local cache' : '对象存储与本地缓存'}
                                            </option>
                                        </select>
                                    </label>
                                    <label className="space-y-1 text-sm">
                                        <span className="block">
                                            {en ? 'Object storage quota budget (bytes)' : '对象存储总额度（字节）'}
                                        </span>
                                        <input
                                            className={input}
                                            type="text"
                                            name="object_storage_budget_bytes"
                                            inputMode="numeric"
                                            pattern="[0-9]{1,18}"
                                            required
                                            defaultValue={data.policy?.object_storage_budget_bytes ?? '0'}
                                        />
                                        <span className={`block text-xs ${muted}`}>
                                            {en ? 'Allocated' : '已分配'} {gibibytes(data.objectStorage.reservedBytes)}{' '}
                                            ·{en ? 'Legacy snapshots' : '独立实例快照'}{' '}
                                            {gibibytes(data.objectStorage.committedBytes)}
                                        </span>
                                    </label>
                                    {policyFields.map(([field, zhLabel, enLabel, type]) => (
                                        <label key={field} className="space-y-1 text-sm">
                                            <span className="block">{en ? enLabel : zhLabel}</span>
                                            <input
                                                className={input}
                                                name={field}
                                                type="text"
                                                inputMode="numeric"
                                                pattern={type === 'bytes' ? '[0-9]{1,18}' : '[0-9]{1,10}'}
                                                required
                                                defaultValue={data.policy?.[field] ?? ''}
                                            />
                                            {type === 'bytes' && data.policy && (
                                                <span className={`block text-xs ${muted}`}>
                                                    {gibibytes(String(data.policy[field]))}
                                                </span>
                                            )}
                                            {field === 'max_running' && (
                                                <span className={`block text-xs ${muted}`}>
                                                    {en
                                                        ? '0 enables resource-based scheduling on nodes configured with a limit of 0.'
                                                        : '全局与节点运行上限均为 0 时，按节点实际资源动态调度。'}
                                                </span>
                                            )}
                                        </label>
                                    ))}
                                </div>
                                <button type="submit" disabled={saving || loading} className={primary}>
                                    {saving ? (en ? 'Saving…' : '保存中…') : en ? 'Save policy' : '保存政策'}
                                </button>
                            </form>
                        </section>

                        <section className={card}>
                            <h2 className="text-lg font-semibold">{en ? 'Worker nodes' : '工作负载节点'}</h2>
                            <details className="mt-3">
                                <summary className="cursor-pointer font-medium text-indigo-500">
                                    {en ? 'Register a node' : '登记新节点'}
                                </summary>
                                <form className="mt-3 space-y-3" onSubmit={registerNode}>
                                    <p className={`text-sm ${muted}`}>
                                        {en
                                            ? 'Use a managed private HTTPS origin and the verified image revision.'
                                            : '填写已受管的私有 HTTPS 地址和验收通过的镜像版本。'}
                                    </p>
                                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                                        <label className="space-y-1 text-sm">
                                            <span className="block">{en ? 'Storage capability' : '存储能力'}</span>
                                            <select className={input} name="storage_mode" defaultValue="local">
                                                <option value="local">{en ? 'Local disk' : '本地磁盘'}</option>
                                                <option value="object">
                                                    {en ? 'Object storage enabled' : '已配置对象存储'}
                                                </option>
                                                <option value="shared">
                                                    {en
                                                        ? 'Shared studio · PostgreSQL + COS'
                                                        : '共享创作台 · PostgreSQL + COS'}
                                                </option>
                                            </select>
                                        </label>
                                        {nodeFields.map(([field, zhLabel, enLabel, type]) => (
                                            <label className="space-y-1 text-sm" key={field}>
                                                <span className="block">{en ? enLabel : zhLabel}</span>
                                                <input
                                                    className={input}
                                                    name={field}
                                                    type="text"
                                                    required
                                                    inputMode={type === 'text' ? 'text' : 'numeric'}
                                                    pattern={
                                                        type === 'integer'
                                                            ? '[0-9]{1,10}'
                                                            : type === 'bytes'
                                                              ? '[0-9]{1,18}'
                                                              : field === 'image_revision'
                                                                ? '[0-9a-f]{40}'
                                                                : undefined
                                                    }
                                                />
                                                {field === 'max_running' && (
                                                    <span className={`block text-xs ${muted}`}>
                                                        {en
                                                            ? 'Match maxRunning in the worker configuration.'
                                                            : '此值须与节点管理进程配置的 maxRunning 一致。'}
                                                    </span>
                                                )}
                                            </label>
                                        ))}
                                    </div>
                                    <button type="submit" disabled={saving || loading} className={primary}>
                                        {en ? 'Register' : '登记'}
                                    </button>
                                </form>
                            </details>
                            {registeredNode && (
                                <div
                                    className="mt-3 rounded-lg border border-amber-400 p-3 space-y-2 text-sm"
                                    role="status"
                                >
                                    <p>
                                        {en
                                            ? 'Node registered. Copy the credential now to configure the worker.'
                                            : '节点已登记。请立即复制凭据配置节点管理进程。'}
                                    </p>
                                    <label className="block">
                                        {en ? 'Node ID' : '节点 ID'}
                                        <input className={input} value={registeredNode.id} readOnly />
                                    </label>
                                    <label className="block">
                                        {en ? 'One-time registration token' : '一次性登记凭据'}
                                        <input className={input} value={registeredNode.bearer} readOnly />
                                    </label>
                                    <button className={button} onClick={() => setRegisteredNode(null)}>
                                        {en ? 'Dismiss' : '关闭'}
                                    </button>
                                </div>
                            )}
                            {!data.nodes.length ? (
                                <p className={`mt-3 text-sm ${muted}`}>
                                    {en ? 'No registered nodes.' : '暂无已登记节点。'}
                                </p>
                            ) : (
                                <div className="mt-3 overflow-x-auto">
                                    <table className={`w-full min-w-[800px] text-left text-sm divide-y ${divider}`}>
                                        <thead>
                                            <tr className={muted}>
                                                {(en
                                                    ? [
                                                          'Node',
                                                          'State / heartbeat',
                                                          'CPU reported available / budget',
                                                          'Memory reported available / budget',
                                                          'Disk available / capacity',
                                                          'Instances',
                                                          'Maintenance',
                                                      ]
                                                    : [
                                                          '节点',
                                                          '状态 / 心跳',
                                                          '上报可用 / CPU 预算',
                                                          '上报可用 / 内存预算',
                                                          '可用 / 总磁盘',
                                                          '实例',
                                                          '节点维护',
                                                      ]
                                                ).map((label) => (
                                                    <th key={label} className="px-2 py-3 font-medium">
                                                        {label}
                                                    </th>
                                                ))}
                                            </tr>
                                        </thead>
                                        <tbody className={`divide-y ${divider}`}>
                                            {data.nodes.map((node) => (
                                                <tr key={node.id}>
                                                    <td className="px-2 py-3">
                                                        <p className="font-medium">{node.name}</p>
                                                        <p className={`text-xs ${muted}`}>
                                                            {node.image_revision.slice(0, 8)}
                                                            {' · '}
                                                            {node.shared_runtime
                                                                ? en
                                                                    ? 'Shared studio'
                                                                    : '共享创作台'
                                                                : node.storage_mode === 'object'
                                                                  ? en
                                                                      ? 'Object storage'
                                                                      : '对象存储'
                                                                  : en
                                                                    ? 'Local disk'
                                                                    : '本地磁盘'}
                                                        </p>
                                                    </td>
                                                    <td className="px-2 py-3">
                                                        <p>{states[node.state] ?? node.state}</p>
                                                        <p className={`text-xs ${muted}`}>
                                                            {node.heartbeat_at
                                                                ? new Date(node.heartbeat_at).toLocaleString()
                                                                : en
                                                                  ? 'No heartbeat'
                                                                  : '无心跳'}
                                                        </p>
                                                    </td>
                                                    <td className="px-2 py-3">
                                                        {node.shared_runtime ? '—' : node.available_cpu_millis / 1000} /{' '}
                                                        {node.cpu_millis / 1000}
                                                    </td>
                                                    <td className="px-2 py-3">
                                                        {node.shared_runtime
                                                            ? '—'
                                                            : gibibytes(node.available_memory_bytes)}{' '}
                                                        / {gibibytes(node.memory_bytes)}
                                                    </td>
                                                    <td className="px-2 py-3">
                                                        {node.shared_runtime
                                                            ? '—'
                                                            : gibibytes(node.available_disk_bytes)}{' '}
                                                        / {gibibytes(node.disk_bytes)}
                                                        {node.storage_mode === 'object' && (
                                                            <div className={`mt-2 space-y-1 text-xs ${muted}`}>
                                                                {node.object_budget ? (
                                                                    <>
                                                                        <p
                                                                            className={
                                                                                node.object_budget.warning
                                                                                    ? 'text-amber-600 font-medium'
                                                                                    : undefined
                                                                            }
                                                                        >
                                                                            COS{' '}
                                                                            {gibibytes(
                                                                                node.object_budget.accountedBytes,
                                                                            )}{' '}
                                                                            /{' '}
                                                                            {gibibytes(node.object_budget.budgetBytes)}
                                                                        </p>
                                                                        <p>
                                                                            {en ? 'Pending reservations' : '未确认预留'}{' '}
                                                                            {gibibytes(node.object_budget.pendingBytes)}
                                                                        </p>
                                                                        <p>
                                                                            {en ? 'Last inventory' : '最近盘点'}{' '}
                                                                            {gibibytes(
                                                                                node.object_budget.inventoryBytes,
                                                                            )}{' '}
                                                                            ·{' '}
                                                                            {new Date(
                                                                                node.object_budget.inventoryAt,
                                                                            ).toLocaleString()}
                                                                        </p>
                                                                        {node.object_budget.warning && (
                                                                            <p className="text-amber-600">
                                                                                {en
                                                                                    ? 'Capacity or inventory warning'
                                                                                    : '容量或盘点告警'}
                                                                            </p>
                                                                        )}
                                                                    </>
                                                                ) : (
                                                                    <p>
                                                                        {en
                                                                            ? 'COS budget not reported'
                                                                            : 'COS 容量尚未上报'}
                                                                    </p>
                                                                )}
                                                            </div>
                                                        )}
                                                    </td>
                                                    <td className="px-2 py-3">
                                                        {node._count.workspaces}{' '}
                                                        {node.shared_runtime
                                                            ? en
                                                                ? 'workspaces'
                                                                : '个工作区'
                                                            : node.max_running > 0
                                                              ? `/ ${node.max_running} ${en ? 'running limit' : '运行上限'}`
                                                              : data.policy?.max_running === 0
                                                                ? en
                                                                    ? '· Dynamic'
                                                                    : '· 动态'
                                                                : en
                                                                  ? '· Global limit applies'
                                                                  : '· 受全局上限约束'}
                                                    </td>
                                                    <td className="px-2 py-3">
                                                        <form
                                                            key={node.state}
                                                            className="flex items-center gap-2"
                                                            onSubmit={(event) => {
                                                                event.preventDefault();
                                                                const form = new FormData(event.currentTarget);
                                                                void update({
                                                                    action: 'node',
                                                                    node_id: node.id,
                                                                    state: form.get('state'),
                                                                });
                                                            }}
                                                        >
                                                            <select
                                                                aria-label={`${node.name} ${en ? 'node state' : '节点状态'}`}
                                                                className={input}
                                                                name="state"
                                                                defaultValue={
                                                                    node.state === 'offline' ? 'draining' : node.state
                                                                }
                                                            >
                                                                {['active', 'draining', 'disabled'].map((state) => (
                                                                    <option key={state} value={state}>
                                                                        {states[state]}
                                                                    </option>
                                                                ))}
                                                            </select>
                                                            <button className={button} disabled={saving || loading}>
                                                                {en ? 'Save' : '保存'}
                                                            </button>
                                                        </form>
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            )}
                        </section>

                        <section className={card}>
                            <div className="flex flex-wrap items-center justify-between gap-3">
                                <h2 className="text-lg font-semibold">
                                    {en ? 'Accounts and workspaces' : '账号与工作台'}
                                </h2>
                                <form
                                    className="flex gap-2"
                                    onSubmit={(event) => {
                                        event.preventDefault();
                                        setLoading(true);
                                        setError('');
                                        if (page === 1 && query === search.trim()) {
                                            void refresh();
                                            return;
                                        }
                                        setPage(1);
                                        setQuery(search.trim());
                                    }}
                                >
                                    <input
                                        className={input}
                                        aria-label={en ? 'Search email' : '搜索邮箱'}
                                        placeholder={en ? 'Search email' : '搜索邮箱'}
                                        value={search}
                                        maxLength={100}
                                        onChange={(event) => setSearch(event.target.value)}
                                    />
                                    <button className={button} disabled={loading || saving}>
                                        {en ? 'Search' : '搜索'}
                                    </button>
                                </form>
                            </div>
                            <div className="mt-3 overflow-x-auto">
                                <table className={`w-full min-w-[780px] text-left text-sm divide-y ${divider}`}>
                                    <thead>
                                        <tr className={muted}>
                                            {(en
                                                ? [
                                                      'Account',
                                                      'Tenant',
                                                      'Workspace',
                                                      'Storage used / quota',
                                                      'Access',
                                                      'Increase quota (bytes)',
                                                  ]
                                                : [
                                                      '账号',
                                                      '所属租户',
                                                      '工作台',
                                                      '存储已用 / 额度',
                                                      '创作权限',
                                                      '扩大额度（字节）',
                                                  ]
                                            ).map((label) => (
                                                <th key={label} className="px-2 py-3 font-medium">
                                                    {label}
                                                </th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody className={`divide-y ${divider}`}>
                                        {data.accounts.map((account) => {
                                            const workspace = account.workspace;
                                            return (
                                                <tr key={account.id}>
                                                    <td className="px-2 py-3 break-all">
                                                        <p>{account.email}</p>
                                                        <p className={`text-xs ${muted}`}>
                                                            {account.role} · {account.status}
                                                        </p>
                                                    </td>
                                                    <td className="px-2 py-3">
                                                        {account.tenant?.brand_name ?? 'LLmRoute'}
                                                    </td>
                                                    <td className="px-2 py-3">
                                                        <p>
                                                            {workspace
                                                                ? (states[workspace.state] ?? workspace.state)
                                                                : en
                                                                  ? 'Unallocated'
                                                                  : '未分配'}
                                                        </p>
                                                        {workspace?.node_id && (
                                                            <p className={`text-xs ${muted}`}>
                                                                {
                                                                    data.nodes.find(
                                                                        (node) => node.id === workspace.node_id,
                                                                    )?.name
                                                                }
                                                            </p>
                                                        )}
                                                        {workspace?.last_error_code && (
                                                            <p className="text-xs text-red-500">
                                                                {workspace.last_error_code}
                                                            </p>
                                                        )}
                                                    </td>
                                                    <td className="px-2 py-3">
                                                        {workspace
                                                            ? `${gibibytes(workspace.storage_used_bytes)} / ${gibibytes(workspace.storage_quota_bytes)}`
                                                            : '—'}
                                                        {workspace && (
                                                            <p className={`text-xs ${muted}`}>
                                                                {workspace.shared_revision != null
                                                                    ? en
                                                                        ? 'Shared · PostgreSQL + COS'
                                                                        : '共享 · PostgreSQL + COS'
                                                                    : workspace.storage_mode === 'object'
                                                                      ? workspace.cache_present
                                                                          ? en
                                                                              ? 'Object storage · cache reserved'
                                                                              : '对象存储 · 已预留缓存'
                                                                          : en
                                                                            ? 'Object storage · cache released'
                                                                            : '对象存储 · 已释放缓存'
                                                                      : en
                                                                        ? 'Local persistent disk'
                                                                        : '本地持久磁盘'}
                                                            </p>
                                                        )}
                                                        {workspace?.object_stored_bytes !== null &&
                                                            workspace?.object_stored_bytes !== undefined && (
                                                                <p className={`text-xs ${muted}`}>
                                                                    {en ? 'Snapshot' : '独立实例快照'}{' '}
                                                                    {gibibytes(workspace.object_stored_bytes)}
                                                                </p>
                                                            )}
                                                        {workspace?.state === 'stopped' &&
                                                            workspace.storage_mode === 'local' &&
                                                            data.nodes.some(
                                                                (node) =>
                                                                    node.id === workspace.node_id &&
                                                                    node.storage_mode === 'object',
                                                            ) && (
                                                                <button
                                                                    className={`mt-2 ${button}`}
                                                                    disabled={saving || loading}
                                                                    onClick={() =>
                                                                        void update({
                                                                            action: 'convert_storage',
                                                                            workspace_id: workspace.id,
                                                                        })
                                                                    }
                                                                >
                                                                    {en ? 'Move to object storage' : '迁入对象存储'}
                                                                </button>
                                                            )}
                                                    </td>
                                                    <td className="px-2 py-3">
                                                        <button
                                                            className={button}
                                                            disabled={saving || loading}
                                                            onClick={() =>
                                                                void update({
                                                                    action: 'account',
                                                                    user_id: account.id,
                                                                    disabled: !account.toonflow_disabled,
                                                                })
                                                            }
                                                        >
                                                            {account.toonflow_disabled
                                                                ? en
                                                                    ? 'Enable'
                                                                    : '启用'
                                                                : en
                                                                  ? 'Disable'
                                                                  : '停用'}
                                                        </button>
                                                    </td>
                                                    <td className="px-2 py-3">
                                                        {workspace &&
                                                        (workspace.state === 'stopped' ||
                                                            workspace.shared_revision != null) ? (
                                                            <form
                                                                key={workspace.storage_quota_bytes}
                                                                className="flex gap-2"
                                                                onSubmit={(event) => {
                                                                    event.preventDefault();
                                                                    const form = new FormData(event.currentTarget);
                                                                    void update({
                                                                        action: 'resize',
                                                                        workspace_id: workspace.id,
                                                                        quota_bytes: String(form.get('quota')),
                                                                    });
                                                                }}
                                                            >
                                                                <input
                                                                    aria-label={`${account.email} ${en ? 'storage quota' : '存储额度'}`}
                                                                    className={input}
                                                                    name="quota"
                                                                    type="text"
                                                                    inputMode="numeric"
                                                                    pattern="[0-9]{1,18}"
                                                                    required
                                                                    defaultValue={workspace.storage_quota_bytes}
                                                                />
                                                                <button className={button} disabled={saving || loading}>
                                                                    {en ? 'Apply' : '应用'}
                                                                </button>
                                                            </form>
                                                        ) : workspace ? (
                                                            <span className={muted}>
                                                                {en
                                                                    ? 'Requires stopped workspace'
                                                                    : '工作台停止后可调整'}
                                                            </span>
                                                        ) : (
                                                            '—'
                                                        )}
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                            {!data.accounts.length && (
                                <p className={`mt-3 text-sm ${muted}`}>
                                    {en ? 'No matching accounts.' : '暂无匹配账号。'}
                                </p>
                            )}
                            <div className={`mt-4 flex items-center justify-between text-sm ${muted}`}>
                                <span>{en ? `${data.total} accounts` : `共 ${data.total} 个账号`}</span>
                                <div className="flex gap-2">
                                    <button
                                        className={button}
                                        disabled={page <= 1 || loading || saving}
                                        onClick={() => {
                                            setLoading(true);
                                            setPage(page - 1);
                                        }}
                                    >
                                        {en ? 'Previous' : '上一页'}
                                    </button>
                                    <button
                                        className={button}
                                        disabled={page * 50 >= data.total || loading || saving}
                                        onClick={() => {
                                            setLoading(true);
                                            setPage(page + 1);
                                        }}
                                    >
                                        {en ? 'Next' : '下一页'}
                                    </button>
                                </div>
                            </div>
                        </section>
                    </div>
                )
            )}
        </PayPageLayout>
    );
}

export default function StudioAdminPage() {
    return (
        <Suspense>
            <StudioAdminContent />
        </Suspense>
    );
}
