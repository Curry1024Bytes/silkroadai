'use client';
import { PLATFORM_MONEY } from '@/lib/format/platform-money';
import { useEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import { ArrowRight, Check, History, RefreshCw, Settings2, ShieldCheck } from 'lucide-react';
import type { Command, Edition, Overview, ReviewRow } from '@/lib/price-library/schema';
import { cellName, compareCell, savingsLabel, sourceName, unitName, type Rates } from '@/lib/price-library/specs';
import { origin, suggested } from '@/lib/price-library/review';
import {
    checkPublication,
    endpoint,
    historyUrl,
    publishReference,
    type Publication,
    type PublishResult,
} from './publication';
import styles from './library.module.css';

const swr = { revalidateOnFocus: false, revalidateOnReconnect: false, shouldRetryOnError: false };
async function request<T>(url: string, cmd?: Command): Promise<T> {
    const res = await fetch(
        url,
        cmd
            ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) }
            : { cache: 'no-store', signal: AbortSignal.timeout(30000) },
    );
    const body = await res.json();
    if (!res.ok) throw Error(body.error || 'Request failed');
    return body;
}
const date = (value: string | null) =>
    value ? new Date(value).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 16) : '—';
const money = (v: number | undefined) =>
    v == null ? '—' : `${PLATFORM_MONEY.symbol}${v.toLocaleString('en-US', { maximumFractionDigits: 10 })}`;
function editionLabel(e: Edition, en: boolean) {
    if (!e.active) return en ? 'Withdrawn' : '已撤回';
    if (e.action.startsWith('restore:')) return `${en ? 'Restored from' : '恢复自'} v${e.action.split(':')[1]}`;
    if (e.action === 'auto') return en ? 'Auto-published' : '自动发布';
    if (e.action === 'auto-partial') return en ? 'Auto-published · matched items' : '自动发布 · 仅一致项';
    return en ? 'Manually approved' : '人工审核发布';
}
function SourceChange({ price, previous }: { price?: number; previous?: number }) {
    if (price == null || previous == null || price === previous) return null;
    const sign = price > previous ? '+' : '−';
    const relative = previous ? Math.abs(price / previous - 1) * 100 : null;
    return (
        <small className={styles.delta}>
            {sign}
            {money(Math.abs(price - previous))}
            {relative != null && ` (${sign}${+relative.toFixed(2)}%)`}
        </small>
    );
}
const filters = {
    all: ['全部', 'All'],
    changed: ['价格变动', 'Changes'],
    full: ['两源一致', 'Matched'],
    partial: ['缺项', 'Partial'],
    conflict: ['冲突', 'Conflicts'],
    missing: ['未匹配', 'Unmatched'],
    local: ['本地维护', 'Local'],
    published: ['已发布', 'Published'],
};
type Filter = keyof typeof filters;
const matches = (r: ReviewRow, k: Filter) => k === 'all' || (k === 'changed' ? r.changed : r.status === k);
type Save = (cmd: Exclude<Command, { action: 'publish' }>) => void;
type PublishDraft = { row: ReviewRow; rates: Rates; version: number };
export function PriceLibrary({ locale }: { locale: string }) {
    const en = locale === 'en',
        t = (zh: string, us: string) => (en ? us : zh);
    const { data, error, mutate } = useSWR<Overview, Error>(endpoint, (url: string) => request<Overview>(url), swr);
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);
    // Keep the reviewed snapshot and its receipt outside the version-keyed editor.
    const [draft, setDraft] = useState<PublishDraft | null>(null);
    const [failure, setFailure] = useState('');
    const [filter, setFilter] = useState<Filter>('all');
    const [slug, setSlug] = useState('');
    const [mode, setMode] = useState<'review' | 'batch' | 'settings'>('review');
    if (!data)
        return (
            <div role="status">
                {error ? (
                    <button onClick={() => void mutate()}>{t('加载失败，重新加载', 'Retry')}</button>
                ) : (
                    t('正在读取价格库…', 'Loading…')
                )}
            </div>
        );
    const { rows, version } = data;
    const pool = rows.filter((r) => matches(r, filter));
    const row = pool.find((r) => r.slug === slug) ?? pool[0];
    const batch = rows.filter((r) => r.batch);
    const save: Save = async (cmd) => {
        if (busy) return;
        setBusy(true);
        setFailure('');
        setNotice('');
        try {
            const result = await request<{ published?: number; failed?: boolean }>(endpoint, cmd);
            await mutate();
            setMode('review');
            if (cmd.action === 'refresh') {
                if (!result.failed)
                    setNotice(
                        result.published
                            ? t(
                                  `已首次发布 ${result.published} 个模型的参考价。`,
                                  `Published initial references for ${result.published} models.`,
                              )
                            : t('检查结束，公开价格未变。', 'Check finished. No public changes.'),
                    );
            } else
                setNotice(
                    cmd.action === 'settings'
                        ? t('展示设置已保存。', 'Settings saved.')
                        : t('官方价格库已更新。', 'Price library updated.'),
                );
        } catch (e) {
            setFailure(e instanceof Error ? e.message : t('操作失败', 'Action failed'));
        } finally {
            setBusy(false);
        }
    };
    return (
        <div className={styles.library}>
            <div className={styles.bar}>
                <div>
                    <h1>{t('官方价格库', 'Official price library')}</h1>
                    <p>
                        {t(
                            '主站和代理站共享已发布的参考价。各站独立展示售价，不影响实际扣费。',
                            'Published references are shared across sites. Each site keeps its own sale prices and billing.',
                        )}
                    </p>
                </div>
                <div className={styles.actions}>
                    <button disabled={busy} onClick={() => setMode(mode === 'settings' ? 'review' : 'settings')}>
                        <Settings2 size={15} />
                        {t('展示设置', 'Settings')}
                    </button>
                    <button disabled={busy} onClick={() => void save({ action: 'refresh', version })}>
                        <RefreshCw size={15} className={busy ? 'animate-spin' : ''} />
                        {data.autoPublish ? t('检查并自动发布', 'Check & auto-publish') : t('检查更新', 'Check now')}
                    </button>
                    <button
                        disabled={busy || !batch.length}
                        className={styles.primary}
                        onClick={() => setMode(mode === 'batch' ? 'review' : 'batch')}
                    >
                        <ShieldCheck size={16} />
                        {t('批量审核', 'Batch review')} · {batch.length}
                    </button>
                </div>
            </div>
            <div className={styles.meta}>
                <span>{data.automatic ? t('每日自动检查', 'Daily checks') : t('仅手动检查', 'Manual checks')}</span>
                <span>
                    {data.autoPublish
                        ? t('自动首次发布已开启', 'Auto-publish on')
                        : t('仅人工发布', 'Manual approval only')}
                </span>
                <span>
                    {t('上次成功同步', 'Last successful sync')} {date(data.fetchedAt)} UTC+8
                </span>
                <span>{t('价格单位：$', 'Prices in $')}</span>
            </div>
            {data.error && (
                <div className={styles.warn}>
                    {date(data.checkedAt)} · {data.error}
                </div>
            )}
            {failure ? (
                <p role="alert" className={styles.warn}>
                    {failure} <button onClick={() => location.reload()}>{t('重新加载', 'Reload')}</button>
                </p>
            ) : (
                notice && <p role="status">{notice}</p>
            )}
            <fieldset disabled={busy} key={version}>
                {mode === 'settings' ? (
                    <Settings data={data} save={save} en={en} close={() => setMode('review')} />
                ) : mode === 'batch' ? (
                    <Batch rows={batch} version={version} en={en} save={save} close={() => setMode('review')} />
                ) : (
                    <>
                        <div className={styles.filters}>
                            {(Object.keys(filters) as Filter[]).map((k) => (
                                <button key={k} aria-pressed={k === filter} onClick={() => setFilter(k)}>
                                    {filters[k][+en]} <b>{rows.filter((r) => matches(r, k)).length}</b>
                                </button>
                            ))}
                        </div>
                        {row ? (
                            <>
                                <div className={styles.selectors}>
                                    <label>
                                        {t('厂商', 'Vendor')}
                                        <select
                                            value={row.vendor}
                                            onChange={(e) =>
                                                setSlug(pool.find((r) => r.vendor === e.target.value)!.slug)
                                            }
                                        >
                                            {[...new Set(pool.map((r) => r.vendor))].map((v) => (
                                                <option key={v}>{v}</option>
                                            ))}
                                        </select>
                                    </label>
                                    <label>
                                        {t('在售模型', 'Model')}
                                        <select value={row.slug} onChange={(e) => setSlug(e.target.value)}>
                                            {pool
                                                .filter((r) => r.vendor === row.vendor)
                                                .map((r) => (
                                                    <option key={r.slug} value={r.slug}>
                                                        {r.slug} · {filters[r.status][+en]}
                                                        {r.changed ? ' ↑↓' : ''}
                                                    </option>
                                                ))}
                                        </select>
                                    </label>
                                </div>
                                <Editor
                                    key={row.slug}
                                    row={row}
                                    data={data}
                                    save={save}
                                    en={en}
                                    onReview={(rates) => {
                                        setNotice('');
                                        setFailure('');
                                        setDraft({ row, rates, version });
                                    }}
                                />
                            </>
                        ) : (
                            <section>{t('当前筛选下没有在售模型。', 'No matching models.')}</section>
                        )}
                    </>
                )}
            </fieldset>
            {draft && (
                <PublishConfirmation {...draft} en={en} onCancel={() => setDraft(null)} refresh={() => mutate()} />
            )}
        </div>
    );
}
function Settings({ data, save, en, close }: { data: Overview; save: Save; en: boolean; close: () => void }) {
    const [automatic, setAutomatic] = useState(data.automatic);
    const [autoPublish, setAutoPublish] = useState(data.autoPublish);
    const eligible = data.rows.filter((r) => Object.keys(r.autoRates).length);
    const complete = eligible.filter((r) => r.batch).length;
    return (
        <section>
            <h2>{en ? 'Display settings' : '展示设置'}</h2>
            <form
                className={styles.settings}
                onSubmit={(e) => {
                    e.preventDefault();
                    if (
                        autoPublish &&
                        !data.autoPublish &&
                        !confirm(
                            en
                                ? 'Allow future manual and scheduled checks to publish matching rates on all sites? Saving alone will not publish.'
                                : '允许后续手动和定时检查将两源一致项首次发布到主站及代理站？本次保存不会立即发布。',
                        )
                    )
                        return;
                    save({
                        action: 'settings',
                        version: data.version,
                        automatic,
                        autoPublish,
                    });
                }}
            >
                <div className={styles.actions}>
                    <label>
                        <input type="checkbox" checked={automatic} onChange={(e) => setAutomatic(e.target.checked)} />{' '}
                        {en ? 'Check daily' : '每日自动检查'}
                    </label>
                </div>
                <div className={styles.policy}>
                    <label>
                        <input
                            type="checkbox"
                            checked={autoPublish}
                            onChange={(e) => setAutoPublish(e.target.checked)}
                        />{' '}
                        <strong>
                            {en
                                ? 'Auto-publish matching items on first publication'
                                : '首次发布时，自动发布两源一致的计费项'}
                        </strong>
                    </label>
                    <p>
                        {en
                            ? 'Applies to the next successful manual or daily check. Missing items stay hidden. Conflicts, conditional pricing, previous editions and withdrawals require manual review. The feeds may share data.'
                            : '从下次手动或每日检查成功时生效。缺项留空；价格冲突、条件定价、已有版本或已撤回的模型均需人工处理。两个来源可能共用数据。'}
                    </p>
                    <details>
                        <summary>
                            {en
                                ? `Latest eligible matches: ${complete} complete · ${eligible.length - complete} partial`
                                : `最近同步预览：完整 ${complete} 个 · 部分 ${eligible.length - complete} 个`}
                        </summary>
                        {eligible.length ? (
                            eligible.map((row) => (
                                <div className={styles.batchRow} key={row.slug}>
                                    <strong>{row.slug}</strong>
                                    <span>
                                        {row.specs
                                            .filter((c) => row.autoRates[c.key] != null)
                                            .map(
                                                (c) =>
                                                    `${cellName(c, en)} ${money(row.autoRates[c.key])}/${unitName(c.unit, en)}`,
                                            )
                                            .join(' · ')}
                                    </span>
                                </div>
                            ))
                        ) : (
                            <p>
                                {en
                                    ? 'No eligible items in the latest valid snapshot.'
                                    : '当前没有符合条件的计费项，请检查同步状态。'}
                            </p>
                        )}
                    </details>
                </div>
                <div className={styles.actions}>
                    <button type="button" onClick={close}>
                        {en ? 'Cancel' : '取消'}
                    </button>
                    <button className={styles.primary}>{en ? 'Save settings' : '保存设置'}</button>
                </div>
            </form>
        </section>
    );
}
function Batch({
    rows,
    version,
    save,
    en,
    close,
}: {
    rows: ReviewRow[];
    version: number;
    save: Save;
    en: boolean;
    close: () => void;
}) {
    const [selected, setSelected] = useState<string[]>([]);
    return (
        <section>
            <h2>{en ? 'Review matching rates' : '批量审核 · 两源一致'}</h2>
            <p>
                {en
                    ? 'Only unpublished models with exact matches. The feeds may share data. Verify with the provider before publishing.'
                    : '仅限首次发布、全部规格一致的模型。两处数据可能同源，请对照原厂确认后勾选。'}
            </p>
            <label>
                <input
                    type="checkbox"
                    checked={!!rows.length && selected.length === rows.length}
                    onChange={(e) => setSelected(e.target.checked ? rows.map((r) => r.slug) : [])}
                />{' '}
                {en ? 'Select all' : '全选'} · BaseLLM + models.dev
            </label>
            {rows.map((r) => (
                <label key={r.slug} className={styles.batchRow}>
                    <input
                        type="checkbox"
                        checked={selected.includes(r.slug)}
                        onChange={(e) =>
                            setSelected(e.target.checked ? [...selected, r.slug] : selected.filter((s) => s !== r.slug))
                        }
                    />
                    <strong>{r.slug}</strong>
                    <span>
                        {r.specs
                            .map((c) => `${cellName(c, en)} ${money(r.candidate.base[c.key])}/${unitName(c.unit, en)}`)
                            .join(' · ')}
                    </span>
                </label>
            ))}
            <div className={styles.actions}>
                <button onClick={close}>{en ? 'Back' : '返回'}</button>
                <button
                    className={styles.primary}
                    disabled={!selected.length}
                    onClick={() => {
                        if (
                            confirm(
                                en
                                    ? `Publish ${selected.length} models?`
                                    : `确认发布这 ${selected.length} 个模型的参考价？`,
                            )
                        )
                            save({ action: 'batch', version, slugs: selected, confirmed: true });
                    }}
                >
                    {en ? 'Confirm & publish' : '确认发布'} · {selected.length}
                </button>
            </div>
        </section>
    );
}
type PublicationState = PublishResult | 'submitting' | 'checking' | 'refreshing' | null;
function publicationFeedback(
    state: Exclude<PublicationState, { status: 'published' } | 'refreshing'>,
    t: (zh: string, en: string) => string,
) {
    if (!state) return { label: t('确认发布参考价', 'Publish reference prices') };
    if (state === 'submitting') return { label: t('发布中…', 'Publishing…') };
    if (state === 'checking') return { label: t('正在核对版本历史…', 'Checking history…') };
    if (state.status === 'rejected' || state.status === 'changed') {
        return {
            label: t('重新加载价格库', 'Reload library'),
            reload: true,
            message:
                state.status === 'rejected'
                    ? t(`发布失败：${state.error}`, `Publication failed: ${state.error}`)
                    : t(
                          '价格库已有其他变更，请重新加载后核对。',
                          'The library changed. Reload and review the latest prices.',
                      ),
        };
    }
    const reason =
        typeof state.problem === 'number'
            ? `HTTP ${state.problem}`
            : {
                  network: t('网络请求失败', 'Network request failed'),
                  timeout: t('请求超时', 'Request timed out'),
                  response: t('发布回执异常', 'Invalid response'),
              }[state.problem];
    if (state.status === 'notFound')
        return {
            label: t('重试发布', 'Retry publication'),
            message: t(
                `${reason}。版本历史中暂未查到新版本。草稿已保留，可重试发布。`,
                `${reason}. No new revision found yet. Your draft is here; you can retry.`,
            ),
        };
    return {
        label: t('重新核对结果', 'Check again'),
        message:
            state.problem === 401
                ? t(
                      '登录已失效。请在新标签页登录，再回来核对结果。',
                      'Sign in again in another tab, then return to check the result.',
                  )
                : t(
                      `${reason}。暂时无法核对版本历史。重新核对不会重复提交。`,
                      `${reason}. History unavailable. Check again without resubmitting.`,
                  ),
    };
}
function PublishConfirmation({
    row,
    rates,
    version,
    en,
    onCancel,
    refresh,
}: PublishDraft & {
    en: boolean;
    onCancel: () => void;
    refresh: () => Promise<Overview | undefined>;
}) {
    const t = (zh: string, us: string) => (en ? us : zh);
    const dialog = useRef<HTMLDialogElement>(null);
    const [acknowledged, setAcknowledged] = useState(false);
    const [result, setResult] = useState<PublicationState>(null);
    const submitting = result === 'submitting' || result === 'checking';
    const currency = PLATFORM_MONEY.currency;
    const current = row.current?.active ? row.current.content : null;
    const entries = row.specs.flatMap((spec) => {
        const value = rates[spec.key];
        if (value == null) return [];
        const source = origin(spec.key, value, currency, row.candidate);
        const conflict =
            row.candidate.base[spec.key] != null &&
            row.candidate.dev[spec.key] != null &&
            row.candidate.base[spec.key] !== row.candidate.dev[spec.key];
        return [{ spec, value, source, conflict }];
    });
    const flagged = entries.filter((entry) => entry.source === 'estimate' || entry.conflict);
    const manualReviewRequired = flagged.length > 0 || row.candidate.unsupported || row.status === 'missing';

    useEffect(() => {
        const element = dialog.current;
        element?.showModal();
        return () => {
            if (element?.open) element.close();
        };
    }, []);

    const submit = async () => {
        if (typeof result === 'string' || (manualReviewRequired && !acknowledged)) return;
        const draft: Publication = {
            command: { action: 'publish', version, slug: row.slug, rates, currency, confirmed: true },
            previousRevision: row.current?.revision ?? 0,
            refresh,
            onPublished: () => setResult('refreshing'),
        };
        if (result?.status === 'unknown') {
            setResult('checking');
            setResult(await checkPublication(draft, result.problem));
        } else if (!result || result.status === 'notFound') {
            setResult('submitting');
            setResult(await publishReference(draft, () => setResult('checking'), !!result));
        }
    };

    if (result === 'refreshing' || (!submitting && result?.status === 'published')) {
        const refreshing = result === 'refreshing';
        const needsReload = !refreshing && !result.refreshed;
        return (
            <dialog
                ref={dialog}
                className={`${styles.publishDialog} ${styles.publishReceipt}`}
                aria-labelledby="price-result-title"
                aria-describedby="price-result-description"
                onCancel={(event) => {
                    event.preventDefault();
                    if (!refreshing) onCancel();
                }}
            >
                <div role="status">
                    <h2 id="price-result-title">
                        <Check size={24} aria-hidden />
                        {t('参考价发布成功', 'Reference prices published')}
                    </h2>
                    {!refreshing && result.verifiedRevision && (
                        <p>
                            {t(
                                `已核对版本历史：v${result.verifiedRevision} 与本次价格一致。`,
                                `Verified matching prices in revision v${result.verifiedRevision}.`,
                            )}
                        </p>
                    )}
                    <p id="price-result-description">
                        {t(
                            `「${row.slug}」已发布 ${entries.length} 项参考价。分组倍率和实际扣费未变。`,
                            `Published ${entries.length} reference prices for “${row.slug}”. Multipliers and billing are unchanged.`,
                        )}
                    </p>
                    {refreshing && <p>{t('正在刷新价格库…', 'Refreshing the price library…')}</p>}
                </div>
                {needsReload && (
                    <p role="alert" className={styles.warn}>
                        {t('列表未刷新，请重新加载，不要重复发布。', 'Reload the list. Do not publish again.')}
                    </p>
                )}
                <div className={styles.publishActions}>
                    <button
                        type="button"
                        className={styles.primary}
                        disabled={refreshing}
                        onClick={needsReload ? () => location.reload() : onCancel}
                    >
                        {needsReload ? t('重新加载价格库', 'Reload library') : t('完成', 'Done')}
                    </button>
                </div>
            </dialog>
        );
    }

    const feedback = publicationFeedback(result, t);
    return (
        <dialog
            ref={dialog}
            className={styles.publishDialog}
            aria-labelledby="price-publish-title"
            aria-describedby="price-publish-description"
            onCancel={(event) => {
                event.preventDefault();
                if (!submitting) onCancel();
            }}
        >
            <h2 id="price-publish-title">
                {t(`确认发布「${row.slug}」参考价？`, `Publish reference prices for “${row.slug}”?`)}
            </h2>
            <p id="price-publish-description">
                {t(
                    '发布后，主站和代理站的模型广场都会使用这版官方参考价。它不会修改分组倍率或实际扣费。',
                    'This reference edition will be shared by the main and agent plazas. It does not change group multipliers or actual billing.',
                )}
            </p>
            <div className={styles.publishSummary}>
                <strong>
                    {t('将展示', 'Will show')} {entries.length} / {row.specs.length} {t('项价格', 'prices')}
                </strong>
                {row.specs.length - entries.length > 0 && (
                    <span>
                        {t(
                            `另外 ${row.specs.length - entries.length} 项留空，发布后会在模型广场隐藏。`,
                            `${row.specs.length - entries.length} blank items will be hidden from the plaza.`,
                        )}
                    </span>
                )}
                <span>
                    {t(
                        '当前选择的分组只用于预览售价；这次发布覆盖该模型的所有分组。',
                        'The selected group is preview-only; this publishes the reference for all groups.',
                    )}
                </span>
            </div>
            <div className={styles.publishRates}>
                <div className={styles.publishRateHeader}>
                    <span>{t('计费项', 'Item')}</span>
                    <span>{t('当前 → 发布后', 'Current → New')}</span>
                    <span>{t('来源', 'Source')}</span>
                </div>
                {entries.map(({ spec, value, source, conflict }) => {
                    const previous = current?.rates[spec.key];
                    const risky = source === 'estimate' || conflict;
                    return (
                        <div className={styles.publishRate} key={spec.key}>
                            <strong>
                                {cellName(spec, en)} <small>/ {unitName(spec.unit, en)}</small>
                            </strong>
                            <span>
                                {previous == null ? t('未发布', 'Not published') : money(previous)}
                                {' → '}
                                {money(value)}
                            </span>
                            <span className={risky ? styles.attention : undefined}>
                                {sourceName(source, en)}
                                {source === 'estimate' && (
                                    <small>{t('这是推算值，请核实', 'Estimated — verify this value')}</small>
                                )}
                                {conflict && <small>{t('两个来源价格不一致', 'Sources disagree')}</small>}
                            </span>
                        </div>
                    );
                })}
            </div>
            {manualReviewRequired && (
                <div className={styles.publishWarning} role="alert">
                    <strong>{t('发布前请先核对', 'Review before publishing')}</strong>
                    <p>
                        {flagged.length
                            ? t(
                                  '上方标记的推算价或来源冲突项需要对照厂商价目表确认。',
                                  'Verify estimated or conflicting prices against the provider’s price list.',
                              )
                            : t(
                                  '部分价格没有可直接匹配的来源，或计费规则无法识别。请确认手动填写的金额正确。',
                                  'Some prices have no direct source match or use an unsupported billing rule. Verify the entered amounts.',
                              )}
                    </p>
                    <label>
                        <input
                            type="checkbox"
                            disabled={!!result}
                            checked={acknowledged}
                            onChange={(event) => setAcknowledged(event.target.checked)}
                        />
                        {t(
                            '我已核对这些价格，确认继续发布。',
                            'I have reviewed these prices and want to publish them.',
                        )}
                    </label>
                </div>
            )}
            {feedback.message && (
                <p className={styles.publishError} role="alert">
                    {feedback.message}
                </p>
            )}
            <div className={styles.publishActions}>
                <button type="button" disabled={submitting} onClick={onCancel}>
                    {t('返回检查', 'Go back and review')}
                </button>
                <button
                    type="button"
                    className={styles.primary}
                    disabled={submitting || (manualReviewRequired && !acknowledged)}
                    onClick={feedback.reload ? () => location.reload() : () => void submit()}
                >
                    {submitting && <RefreshCw size={16} className="motion-safe:animate-spin" aria-hidden />}
                    <span role="status">{feedback.label}</span>
                </button>
            </div>
        </dialog>
    );
}
function Editor({
    row,
    data,
    save,
    en,
    onReview,
}: {
    row: ReviewRow;
    data: Overview;
    save: Save;
    en: boolean;
    onReview: (rates: Rates) => void;
}) {
    const t = (zh: string, us: string) => (en ? us : zh);
    const { slug, candidate, current, specs, groups, existing } = row;
    const old = current?.active ? current.content : null;
    const { metadata, base, dev } = candidate;
    const [view, setView] = useState<'review' | 'preview' | 'history'>('review');
    const [index, setIndex] = useState(0);
    const currency = PLATFORM_MONEY.currency;
    const [values, setValues] = useState<Rates>(() => old?.rates ?? suggested(row));
    const group = groups[index];
    const rates = Object.fromEntries(specs.flatMap(({ key }) => (values[key] != null ? [[key, values[key]]] : [])));
    const version = data.version;
    const changed = old
        ? Object.keys({ ...rates, ...old.rates }).filter((k) => old.rates[k] !== rates[k]).length
        : null;
    return (
        <section>
            <div className={styles.bar}>
                <div>
                    <h2>{slug}</h2>
                    <p>
                        {filters[row.status][+en]} · {groups.length} {t('个分组', 'groups')} · {specs.length}{' '}
                        {t('项规格', 'items')} {current && `· v${current.revision} ${editionLabel(current, en)}`}
                    </p>
                </div>
                <div className={styles.actions}>
                    <button aria-pressed={view === 'review'} onClick={() => setView('review')}>
                        {t('来源核对', 'Review')}
                    </button>
                    <button aria-pressed={view === 'preview'} onClick={() => setView('preview')}>
                        {t('分组预览', 'Preview')}
                    </button>
                    <button aria-pressed={view === 'history'} onClick={() => setView('history')}>
                        <History size={14} />
                        {t('版本历史', 'History')}
                    </button>
                </div>
            </div>
            {view === 'history' ? (
                <Revisions {...{ row, en, save, version }} />
            ) : (
                <>
                    <div className={styles.bar}>
                        <label>
                            {t('分组售价', 'Sale group')}{' '}
                            <select value={index} onChange={(e) => setIndex(Number(e.target.value))}>
                                {groups.map((g, i) => (
                                    <option key={i} value={i}>
                                        {g.label}
                                        {g.multiplier != null ? ` · ${g.multiplier}×` : ''}
                                    </option>
                                ))}
                            </select>
                        </label>
                        {!existing && view === 'review' && (
                            <div className={styles.actions}>
                                <button
                                    disabled={!Object.keys(suggested(row)).length}
                                    onClick={() => setValues({ ...values, ...suggested(row) })}
                                >
                                    {t('填入无冲突项', 'Apply non-conflicting')}
                                </button>
                            </div>
                        )}
                    </div>
                    {existing ? (
                        <p>
                            {t(
                                '沿用已核验的本地官方基准，在原定价入口维护。',
                                'Uses the verified local price maintained in Pricing.',
                            )}
                        </p>
                    ) : (
                        view === 'review' && (
                            <>
                                <p>
                                    {t(
                                        '两源可能同源。对照厂商价目表核对，留空的项目不展示。审核覆盖所有分组，切换分组仅改变售价列。',
                                        'Feeds may share data. Verify with the provider. Blank rates stay hidden. Group selection only changes the sale column.',
                                    )}
                                </p>
                                {candidate.unsupported && (
                                    <p className={styles.warn}>
                                        {t(
                                            '来源包含无法识别的计费规则，请手动核对。',
                                            'Unsupported pricing rule. Review manually.',
                                        )}
                                    </p>
                                )}
                                {row.status === 'missing' && (
                                    <p className={styles.warn}>
                                        {t(
                                            '未找到规格一致的原厂报价，可手动录入。',
                                            'No matching vendor rate. Enter manually.',
                                        )}
                                    </p>
                                )}
                            </>
                        )
                    )}
                    {view === 'review' && !existing ? (
                        <div className={styles.matrix}>
                            <div className={styles.heading}>
                                {[
                                    t('计费项', 'Item'),
                                    'BaseLLM',
                                    'models.dev',
                                    t('分组售价', 'Sale'),
                                    t('当前官方价', 'Live'),
                                    t('拟发布', 'Proposed'),
                                ].map((v) => (
                                    <span key={v}>{v}</span>
                                ))}
                            </div>
                            {specs.map((c) => {
                                const k = c.key,
                                    a = base[k],
                                    b = dev[k],
                                    v = rates[k],
                                    prev = old?.rates[k];
                                const est = a != null && origin(k, a, 'USD', candidate) === 'estimate';
                                const conflict = a != null && b != null && a !== b;
                                const sale = group.cells.find((cell) => cell.key === k)?.sale;
                                return (
                                    <div className={styles.line} key={k}>
                                        <strong>
                                            {cellName(c, en)}
                                            <small>/ {unitName(c.unit, en)}</small>
                                        </strong>
                                        <span data-label="BaseLLM" className={est || conflict ? styles.attention : ''}>
                                            {money(a)}
                                            <SourceChange price={a} previous={prev} />
                                            {est && <small>{t('推算，须核对', 'Estimated')}</small>}
                                            {conflict && <small>{t('冲突', 'Conflict')}</small>}
                                        </span>
                                        <span data-label="models.dev">
                                            {money(b)}
                                            <SourceChange price={b} previous={prev} />
                                        </span>
                                        <span data-label={t('售价', 'Sale')}>{money(sale)}</span>
                                        <span data-label={t('当前', 'Live')}>
                                            {money(prev)}
                                            {prev != null && old && <small>{sourceName(old.sources[k], en)}</small>}
                                        </span>
                                        <span data-label={t('拟发布', 'Proposed')}>
                                            <input
                                                type="number"
                                                min="0"
                                                max="1000000000"
                                                step="any"
                                                aria-label={`${cellName(c, en)} / ${unitName(c.unit, en)} ($)`}
                                                value={v ?? ''}
                                                placeholder={PLATFORM_MONEY.symbol}
                                                onChange={(e) => {
                                                    const next = { ...values };
                                                    if (e.target.value === '') delete next[k];
                                                    else next[k] = Number(e.target.value);
                                                    setValues(next);
                                                }}
                                            />
                                            {v != null && (
                                                <small>
                                                    {sourceName(origin(k, v, currency, candidate), en)}{' '}
                                                    {prev != null &&
                                                        prev !== v &&
                                                        `(${v > prev ? '+' : ''}${+(v - prev).toFixed(9)})`}
                                                </small>
                                            )}
                                        </span>
                                    </div>
                                );
                            })}
                        </div>
                    ) : (
                        <div className={styles.matrix}>
                            {group.cells.map((c) => {
                                const comparison = compareCell(c, {
                                    currency,
                                    rates: existing ? (group.local ?? {}) : rates,
                                    sources: {},
                                    reviewedAt: '',
                                });
                                return (
                                    <div key={c.key} className={styles.preview}>
                                        <strong>
                                            {cellName(c, en)} <small>/ {unitName(c.unit, en)}</small>
                                        </strong>
                                        <span>
                                            {t('参考', 'Reference')} {money(comparison?.rate)}
                                        </span>
                                        <span>
                                            {t('售价', 'Sale')} {money(c.sale)}
                                        </span>
                                        <b>{comparison?.saving != null ? savingsLabel(comparison.saving, en) : '—'}</b>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                    {!!Object.keys(metadata).length && (
                        <div className={styles.meta}>
                            <span>models.dev</span>
                            {metadata.context_length && (
                                <span>
                                    {t('上下文', 'Context')} {metadata.context_length.toLocaleString()}
                                </span>
                            )}
                            {metadata.max_output_tokens && (
                                <span>
                                    {t('最大输出', 'Max output')} {metadata.max_output_tokens.toLocaleString()}
                                </span>
                            )}
                            {metadata.capabilities?.map((v) => (
                                <span key={v}>
                                    {en
                                        ? v
                                        : { tools: '工具调用', reasoning: '推理', structured_output: '结构化输出' }[v]}
                                </span>
                            ))}
                        </div>
                    )}
                    {!existing && (
                        <div className={styles.bar}>
                            <p>
                                {changed != null ? `${changed} ${t('项变动', 'changed')} · ` : ''}
                                {Object.keys(rates).length} / {specs.length} {t('项将展示', 'items visible')}
                            </p>
                            <button
                                disabled={
                                    !Object.keys(rates).length ||
                                    Object.values(rates).some((v) => !Number.isFinite(v) || v < 0 || v > 1e9)
                                }
                                className={styles.primary}
                                onClick={() => onReview(rates)}
                            >
                                <Check size={16} />
                                {t('核对并发布', 'Review & publish')}
                            </button>
                        </div>
                    )}
                </>
            )}
        </section>
    );
}
function Revisions({ row, version, save, en }: { row: ReviewRow; version: number; save: Save; en: boolean }) {
    const { slug, current } = row;
    const { data, error } = useSWR<Edition[]>(
        [endpoint, slug, version],
        () => request<Edition[]>(historyUrl(slug)),
        swr,
    );
    if (!data) return <p>{error ? (en ? 'History unavailable' : '历史加载失败') : '…'}</p>;
    if (!data.length) return <p>{en ? 'No editions yet.' : '暂无发布记录。'}</p>;
    return (
        <>
            {data.map((e) => (
                <div key={e.revision} className={styles.revision}>
                    <div className={styles.bar}>
                        <strong>
                            v{e.revision} · {editionLabel(e, en)} · {date(e.createdAt)}
                        </strong>
                        {e.active && e.revision === current?.revision ? (
                            <button
                                onClick={() => {
                                    if (
                                        confirm(
                                            en ? 'Hide this reference from the plaza?' : '确认从模型广场撤回该参考价？',
                                        )
                                    )
                                        save({ action: 'withdraw', version, slug, confirmed: true });
                                }}
                            >
                                {en ? 'Withdraw' : '撤回展示'}
                            </button>
                        ) : (
                            e.active &&
                            !row.existing && (
                                <button
                                    onClick={() => {
                                        if (
                                            confirm(
                                                en ? 'Restore as a new edition?' : '确认恢复该版本并作为新版本发布？',
                                            )
                                        )
                                            save({
                                                action: 'restore',
                                                version,
                                                slug,
                                                revision: e.revision,
                                                confirmed: true,
                                            });
                                    }}
                                >
                                    {en ? 'Restore' : '恢复此版本'}
                                    <ArrowRight size={14} />
                                </button>
                            )
                        )}
                    </div>
                    {e.active && (
                        <>
                            <p>
                                {en ? 'Reviewed' : '核对时间'} {date(e.content.reviewedAt)} UTC+8
                            </p>
                            {Object.entries(e.content.rates).map(([k, v]) => {
                                const c = row.specs.find((s) => s.key === k);
                                return (
                                    <div key={k}>
                                        {c ? `${cellName(c, en)} / ${unitName(c.unit, en)}` : k} · {money(v)} ·{' '}
                                        {sourceName(e.content.sources[k], en)}
                                    </div>
                                );
                            })}
                        </>
                    )}
                </div>
            ))}
        </>
    );
}
