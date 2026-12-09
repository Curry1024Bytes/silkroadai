'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition, useEffect } from 'react';
import { Button } from '@/components/ui/Button';
import type { Locale } from '@/lib/i18n';

type StudioStats = {
    policy: { enabled: boolean; storage_quota_bytes: string } | null;
    states: { state: string; count: number; storage_quota_bytes: string; storage_used_bytes: string }[];
};

function gibibytes(bytes: string | bigint): string {
    return `${(Number(bytes) / 1073741824).toLocaleString(undefined, { maximumFractionDigits: 2 })} GiB`;
}

export function StudioControl({ enabled, locale }: { enabled: boolean; locale: Locale }) {
    const router = useRouter();
    const [saving, setSaving] = useState(false);
    const [refreshing, startTransition] = useTransition();
    const [error, setError] = useState(false);
    const [stats, setStats] = useState<StudioStats | null>(null);
    const [statsError, setStatsError] = useState(false);
    const en = locale === 'en';

    useEffect(() => {
        const controller = new AbortController();
        fetch('/api/portal/partner/studio', { cache: 'no-store', signal: controller.signal })
            .then(async (response) => {
                if (!response.ok) throw new Error('read failed');
                setStats(await response.json());
                setStatsError(false);
            })
            .catch(() => {
                if (!controller.signal.aborted) setStatsError(true);
            });
        return () => controller.abort();
    }, [enabled]);

    const stateLabels: Record<string, string> = en
        ? {
              pending: 'Pending',
              waiting: 'Waiting',
              starting: 'Starting',
              ready: 'Ready',
              stopping: 'Stopping',
              stopped: 'Stopped',
              failed: 'Failed',
              migrating: 'Maintaining',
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
          };

    async function updateAccess() {
        setSaving(true);
        setError(false);
        try {
            const response = await fetch('/api/portal/partner/studio', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: !enabled }),
            });
            if (!response.ok) throw new Error('update failed');
            startTransition(() => router.refresh());
        } catch {
            setError(true);
        } finally {
            setSaving(false);
        }
    }

    return (
        <section className="rounded-xl border border-portal-line bg-portal-panel p-4 sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0 flex-1 basis-64">
                    <h2 className="font-semibold text-portal-ink">{en ? 'Comic Studio' : '漫剧创作'}</h2>
                    <p className="mt-1 text-sm text-portal-muted">
                        {enabled
                            ? en
                                ? 'Customers with a provisioned workspace can access the studio.'
                                : '已配置工作台的客户可使用漫剧创作。'
                            : en
                              ? 'Customer access is paused.'
                              : '客户创作权限已暂停。'}
                    </p>
                </div>
                <Button
                    variant={enabled ? 'secondary' : 'primary'}
                    loading={saving || refreshing}
                    onClick={updateAccess}
                >
                    {enabled ? (en ? 'Pause access' : '暂停客户权限') : en ? 'Enable access' : '开放客户权限'}
                </Button>
            </div>
            {stats && (
                <div className="mt-5 space-y-3 border-t border-portal-line pt-4 text-sm">
                    <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                        <div>
                            <dt className="text-portal-muted">{en ? 'Workspaces' : '工作台数量'}</dt>
                            <dd className="mt-1 font-semibold text-portal-ink">
                                {stats.states.reduce((sum, row) => sum + row.count, 0)}
                            </dd>
                        </div>
                        <div>
                            <dt className="text-portal-muted">
                                {en ? 'Free storage per new workspace' : '新工作台免费存储'}
                            </dt>
                            <dd className="mt-1 font-semibold text-portal-ink">
                                {stats.policy
                                    ? gibibytes(stats.policy.storage_quota_bytes)
                                    : en
                                      ? 'Not configured'
                                      : '尚未配置'}
                            </dd>
                        </div>
                        <div>
                            <dt className="text-portal-muted">
                                {en ? 'Tenant storage used / allocated' : '租户存储已用 / 已分配'}
                            </dt>
                            <dd className="mt-1 font-semibold text-portal-ink">
                                {gibibytes(stats.states.reduce((sum, row) => sum + BigInt(row.storage_used_bytes), 0n))}{' '}
                                /{' '}
                                {gibibytes(
                                    stats.states.reduce((sum, row) => sum + BigInt(row.storage_quota_bytes), 0n),
                                )}
                            </dd>
                        </div>
                    </dl>
                    <div className="flex flex-wrap gap-2 text-portal-muted">
                        {stats.states.map((row) => (
                            <span key={row.state} className="rounded-md border border-portal-line px-2 py-1">
                                {stateLabels[row.state] ?? row.state} {row.count}
                            </span>
                        ))}
                    </div>
                    {stats.policy?.enabled !== true && (
                        <p className="text-portal-muted">
                            {en ? 'Automatic allocation is currently unavailable.' : '当前自动分配服务尚未启用。'}
                        </p>
                    )}
                </div>
            )}
            {statsError && (
                <p role="alert" className="mt-2 text-sm text-status-error-text">
                    {en ? 'Could not load workspace status.' : '工作台状态加载失败。'}
                </p>
            )}
            {error && (
                <p role="alert" className="mt-2 text-sm text-status-error-text">
                    {en ? 'Could not update access. Try again.' : '创作权限保存失败，请重试。'}
                </p>
            )}
        </section>
    );
}
