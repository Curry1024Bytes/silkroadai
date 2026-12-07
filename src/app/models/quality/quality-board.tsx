'use client';

import { useEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import { Activity, RefreshCw, X } from 'lucide-react';
import { BillingGroupLabel } from '@/components/admin/BillingGroupLabel';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { FormError } from '@/components/ui/FormError';
import { type Locale, intlLocale, pickMessages } from '@/lib/i18n';
import { qualityWindow } from '@/lib/model-quality/types';
import {
    QualityCard,
    pngFrames,
    qualityCell,
    qualityKinds,
    type QualityCheck,
    type QualityItem,
    type QualityKind,
    type QualityRound,
} from './quality-card';
import { qualityMessages } from './messages';

const ENDPOINT = '/api/portal/model-quality';
const FOCUS = 'focus-visible:outline-2 focus-visible:outline-brand-accent focus-visible:outline-offset-2';
type Copy = (typeof qualityMessages)['zh'];
type QualityData = { asOf: string; items: QualityItem[] };
type Selection = { item: QualityItem; round: QualityRound; kind?: QualityKind };
type CheckDetail = QualityCheck & {
    scheduledAt: string;
    prompt: string | null;
    expected: string | null;
    answer: string | null;
    reason: string | null;
    frames: string[];
};

async function fetchJson<T>(url: string): Promise<T> {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error('Model quality request failed');
    return response.json();
}

async function fetchQualityData(url: string): Promise<QualityData | null> {
    const response = await fetch(url, { cache: 'no-store' });
    // Replace previously loaded results when visibility is turned off while this page is open.
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('Model quality request failed');
    return response.json();
}

function formatTime(locale: Locale) {
    return new Intl.DateTimeFormat(intlLocale(locale), {
        timeZone: 'Asia/Shanghai',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    });
}

function CheckResult({ check, copy }: { check: QualityCheck; copy: Copy }) {
    const { data, error, mutate, isValidating } = useSWR<{ check: CheckDetail }>(
        `${ENDPOINT}/${encodeURIComponent(check.id)}`,
        fetchJson,
        {
            refreshInterval: (current) => {
                const state = current?.check.state ?? check.state;
                return state === 'queued' || state === 'running' ? 30_000 : 0;
            },
        },
    );
    const detail = error ? undefined : data?.check;
    const frames = detail ? pngFrames(detail.frames) : [];
    const sections = detail
        ? [
              [copy.reason, detail.reason],
              [copy.prompt, detail.prompt || copy.noPrompt],
              [copy.expected, detail.expected],
              [copy.answer, frames.length ? null : detail.answer || copy.noAnswer],
          ]
        : [];

    return (
        <div className="space-y-4" aria-busy={isValidating}>
            {error ? (
                <FormError severity="banner">
                    <span className="grow">{copy.failed}</span>
                    <button type="button" onClick={() => void mutate()} className={`font-semibold underline ${FOCUS}`}>
                        {copy.refresh}
                    </button>
                </FormError>
            ) : null}
            {!detail && !error ? <p role="status">{copy.loading}</p> : null}
            {detail ? (
                <>
                    <div className="flex flex-wrap items-center gap-3 text-sm text-muted-ink">
                        <span className={`rounded-md px-2.5 py-1 font-semibold ${qualityCell[detail.state].tone}`}>
                            {copy.states[detail.state]}
                        </span>
                        {detail.durationMs === null ? null : (
                            <span>
                                {copy.duration} · {(detail.durationMs / 1000).toFixed(1)} s
                            </span>
                        )}
                    </div>
                    {sections.flatMap(([label, value]) =>
                        value ? (
                            <section key={label}>
                                <h3 className="mb-1.5 text-sm font-semibold text-navy">{label}</h3>
                                <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-brand-border bg-paper-muted p-3 font-mono text-sm leading-relaxed text-ink">
                                    {value}
                                </pre>
                            </section>
                        ) : (
                            []
                        ),
                    )}
                    {frames.length ? (
                        <section>
                            <h3 className="mb-1.5 text-sm font-semibold text-navy">{copy.frames}</h3>
                            <div className="grid gap-3 sm:grid-cols-2">
                                {frames.map((frame, index) => (
                                    <figure
                                        key={index}
                                        className="overflow-hidden rounded-lg border border-brand-border"
                                    >
                                        {/* eslint-disable-next-line @next/next/no-img-element */}
                                        <img
                                            src={`data:image/png;base64,${frame}`}
                                            alt={copy.frame(index + 1)}
                                            className="block w-full bg-paper-muted"
                                            loading="lazy"
                                        />
                                        <figcaption className="px-2.5 py-1.5 text-sm text-muted-ink">
                                            {copy.frame(index + 1)}
                                        </figcaption>
                                    </figure>
                                ))}
                            </div>
                        </section>
                    ) : null}
                </>
            ) : null}
        </div>
    );
}

function RoundDetail({
    item,
    round,
    kind,
    change,
    copy,
    time,
}: Selection & {
    change: (selection: Selection) => void;
    copy: Copy;
    time: Intl.DateTimeFormat;
}) {
    const kinds = qualityKinds(item.protocol);
    const currentKind = kind ?? kinds[0];
    const check = round.checks.find((entry) => entry.kind === currentKind);
    const history = [...item.rounds].sort((a, b) => b.scheduledAt.localeCompare(a.scheduledAt));
    return (
        <>
            <header className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-brand-border bg-surface p-4 sm:p-5">
                <div className="min-w-0">
                    <h2 className="text-lg font-semibold text-navy">
                        <BillingGroupLabel name={item.groupName ?? item.groupLabel} description={item.groupLabel} />
                    </h2>
                    <p className="mt-1 break-words text-sm text-muted-ink">
                        {item.modelLabel} · {copy[round.source]}
                    </p>
                </div>
                <form method="dialog">
                    <Button variant="ghost" type="submit" className="px-3" aria-label={copy.close}>
                        <X size={18} aria-hidden="true" />
                    </Button>
                </form>
            </header>
            <div className="space-y-5 p-4 sm:p-5">
                <div className="flex flex-wrap items-end justify-between gap-3">
                    <label className="grid grow gap-1.5 text-sm font-medium text-navy sm:max-w-sm">
                        {copy.history}
                        <select
                            className={`min-h-11 rounded-lg border border-brand-border bg-surface px-3 text-ink ${FOCUS}`}
                            value={round.scheduledAt}
                            onChange={(event) => {
                                const next = history.find((entry) => entry.scheduledAt === event.target.value);
                                if (next) change({ item, round: next, kind: currentKind });
                            }}
                        >
                            {history.map((entry) => (
                                <option key={entry.scheduledAt} value={entry.scheduledAt}>
                                    {time.format(new Date(entry.scheduledAt))} · {copy[entry.source]} ·{' '}
                                    {copy.states[entry.state]}
                                </option>
                            ))}
                        </select>
                    </label>
                    <span className={`rounded-md px-2.5 py-1 text-sm font-semibold ${qualityCell[round.state].tone}`}>
                        {copy.states[round.state]}
                    </span>
                </div>
                <div
                    role="group"
                    aria-label={copy.check}
                    className="flex flex-wrap gap-2 border-b border-brand-border pb-3"
                >
                    {kinds.map((option) => (
                        <Button
                            key={option}
                            variant={option === currentKind ? 'primary' : 'secondary'}
                            size="sm"
                            type="button"
                            aria-pressed={option === currentKind}
                            onClick={() => change({ item, round, kind: option })}
                        >
                            {copy.kinds[option]}
                        </Button>
                    ))}
                </div>
                {check ? <CheckResult key={check.id} check={check} copy={copy} /> : <p>{copy.noChecks}</p>}
            </div>
        </>
    );
}

export function QualityBoard({ locale }: { locale: Locale }) {
    const copy = pickMessages(qualityMessages, locale);
    const { data, error, mutate, isValidating } = useSWR<QualityData | null>(ENDPOINT, fetchQualityData, {
        refreshInterval: 30_000,
    });
    const [search, setSearch] = useState('');
    const [selected, setSelected] = useState<Selection | null>(null);
    const dialog = useRef<HTMLDialogElement>(null);
    const time = formatTime(locale);
    const normalized = search.trim().toLowerCase();
    const groups = new Map<string, QualityItem[]>();
    for (const item of data?.items ?? []) {
        if (
            ![item.groupName ?? item.groupLabel, item.groupLabel, item.modelLabel, item.modelSlug].some((label) =>
                label.toLowerCase().includes(normalized),
            )
        )
            continue;
        const group = groups.get(item.groupId) ?? [];
        group.push(item);
        groups.set(item.groupId, group);
    }
    const refreshAt = data ? new Date(data.asOf) : null;
    const scheduled = refreshAt
        ? (data?.items ?? []).flatMap((item) =>
              item.enabled
                  ? [qualityWindow(refreshAt, item.intervalMinutes).getTime() + item.intervalMinutes * 60_000]
                  : [],
          )
        : [];
    const nextAt = scheduled.length ? Math.min(...scheduled) : null;
    const currentItem = data?.items.find((item) => item.id === selected?.item.id) ?? selected?.item;
    const currentRound =
        currentItem?.rounds.find((round) => round.scheduledAt === selected?.round.scheduledAt) ?? selected?.round;
    const hasSelection = selected !== null && data !== null;

    useEffect(() => {
        if (hasSelection && dialog.current && !dialog.current.open) dialog.current.showModal();
    }, [hasSelection]);

    if (data === null) {
        return <FormError severity="banner">{copy.failed}</FormError>;
    }

    return (
        <div className="space-y-5">
            <header className="flex flex-wrap items-end justify-between gap-4 border-b border-brand-border pb-5">
                <div>
                    <div className="flex items-center gap-2 text-sm font-medium text-muted-ink">
                        <Activity aria-hidden="true" size={17} />
                        {copy.period} · {copy.timeZone}
                    </div>
                    <h1 className="mt-2 font-display text-3xl font-semibold text-navy sm:text-4xl">{copy.title}</h1>
                    <p className="mt-2 text-muted-ink">{copy.description}</p>
                </div>
                <Button variant="secondary" loading={isValidating} onClick={() => void mutate()}>
                    {!isValidating ? <RefreshCw aria-hidden="true" size={16} /> : null}
                    {copy.refresh}
                </Button>
            </header>
            {error ? <FormError severity="banner">{copy.failed}</FormError> : null}
            {!data && !error ? (
                <p role="status" className="text-sm text-muted-ink">
                    {copy.loading}
                </p>
            ) : null}
            {data ? (
                <>
                    <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2 rounded-lg border border-brand-border bg-surface px-4 py-3 text-sm text-muted-ink">
                        <span>
                            {copy.period} · {copy.cadence}
                        </span>
                        <div className="flex flex-wrap gap-x-4 gap-y-1">
                            {nextAt === null ? null : (
                                <span>
                                    {copy.nextRun} · {time.format(nextAt)}
                                </span>
                            )}
                            {refreshAt ? (
                                <span>
                                    {copy.updatedAt} · {time.format(refreshAt)}
                                </span>
                            ) : null}
                        </div>
                    </div>
                    {data.items.length > 0 ? (
                        <div className="space-y-3">
                            <label className="block max-w-md space-y-1.5 text-sm font-medium text-navy">
                                <span>{copy.search}</span>
                                <Input
                                    type="search"
                                    value={search}
                                    onChange={(event) => setSearch(event.target.value)}
                                />
                            </label>
                            <ul className="flex flex-wrap gap-2 text-xs">
                                {Object.entries(qualityCell).map(([state, cell]) => (
                                    <li key={state} className={`rounded px-2 py-1 ${cell.tone}`}>
                                        {cell.mark ? <span aria-hidden="true">{cell.mark} </span> : null}
                                        {copy.states[state as keyof typeof copy.states]}
                                    </li>
                                ))}
                            </ul>
                        </div>
                    ) : null}
                    {groups.size === 0 ? (
                        <p
                            role="status"
                            className="rounded-xl border border-brand-border bg-surface p-5 text-sm text-muted-ink"
                        >
                            {data.items.length === 0 ? copy.empty : copy.noMatch}
                        </p>
                    ) : null}
                    {Array.from(groups, ([groupId, items]) => (
                        <QualityCard
                            key={groupId}
                            items={items}
                            asOf={data.asOf}
                            copy={copy}
                            time={time}
                            onOpen={(item, round, kind) => setSelected({ item, round, kind })}
                        />
                    ))}
                </>
            ) : null}
            <p className="text-sm text-muted-ink">{copy.footnote}</p>
            <dialog
                ref={dialog}
                aria-label={copy.details}
                onClose={() => setSelected(null)}
                className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-4xl overflow-y-auto rounded-xl border border-brand-border bg-surface text-ink shadow-card-strong backdrop:bg-navy-strong/60"
            >
                {selected && currentItem && currentRound ? (
                    <RoundDetail
                        item={currentItem}
                        round={currentRound}
                        kind={selected.kind}
                        change={setSelected}
                        copy={copy}
                        time={time}
                    />
                ) : null}
            </dialog>
        </div>
    );
}
