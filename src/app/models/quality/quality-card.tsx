'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { ArrowUpRight, ImageIcon } from 'lucide-react';
import useSWR from 'swr';
import { BillingGroupLabel } from '@/components/admin/BillingGroupLabel';
import { Button } from '@/components/ui/Button';
import type { qualityMessages } from './messages';

export type QualityKind = 'reasoning' | 'animation' | 'tool';
export type QualityState = keyof (typeof qualityMessages)['zh']['states'];
type Source = 'automatic' | 'manual';
type Copy = (typeof qualityMessages)['zh'];

export type QualityCheck = { id: string; kind: QualityKind; state: QualityState; durationMs: number | null };
export type QualityRound = { scheduledAt: string; source: Source; state: QualityState; checks: QualityCheck[] };
export type QualityItem = {
    id: string;
    groupId: string;
    groupLabel: string;
    groupName?: string;
    modelSlug: string;
    modelLabel: string;
    protocol: string;
    enabled: boolean;
    intervalMinutes: number;
    latestArtwork: { checkId: string; scheduledAt: string; source: Source } | null;
    rounds: QualityRound[];
    passRate: number | null;
    completed: number;
    passed: number;
};

export const QUALITY_SLOT_MS = 30 * 60_000;
const SLOT_COUNT = 48;
const FOCUS = 'focus-visible:outline-2 focus-visible:outline-brand-accent focus-visible:outline-offset-2';
const SELECT =
    'min-h-11 w-full min-w-0 appearance-auto rounded-lg border border-brand-border bg-surface px-3 text-sm text-ink';

export const qualityCell: Record<QualityState, { tone: string; mark: string }> = {
    passed: { tone: 'bg-status-success-bg text-status-success-text', mark: '✓' },
    anomaly: { tone: 'bg-status-error-bg text-status-error-text', mark: '!' },
    running: { tone: 'bg-status-info-bg text-status-info-text', mark: '●' },
    queued: { tone: 'bg-status-info-bg text-status-info-text', mark: '·' },
    incomplete: { tone: 'bg-status-warning-bg text-status-warning-text', mark: '○' },
    skipped: { tone: 'bg-paper-muted text-muted-ink', mark: '–' },
    unknown: { tone: 'bg-paper-muted text-muted-ink', mark: '' },
};

export function qualityKinds(protocol: string): QualityKind[] {
    return ['reasoning', protocol === 'messages' ? 'tool' : 'animation'];
}

/** Render only base64 PNGs under a fixed media type. */
export function pngFrames(frames: string[]): string[] {
    return frames
        .map((frame) => frame.replace(/^data:image\/png;base64,/, ''))
        .filter((frame) => /^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(frame));
}

function slotOf(value: string) {
    return Math.floor(Date.parse(value) / QUALITY_SLOT_MS) * QUALITY_SLOT_MS;
}

function roundKey(round: QualityRound) {
    return round.scheduledAt + '/' + round.source;
}

function protocolLabel(protocol: string) {
    if (protocol === 'responses') return 'Responses';
    if (protocol === 'chat_completions' || protocol === 'chat') return 'Chat Completions';
    if (protocol === 'messages') return 'Messages';
    return protocol;
}

function meanDuration(rounds: QualityRound[], kinds: QualityKind[]) {
    let measured = 0;
    let elapsed = 0;
    for (const round of rounds) {
        if (round.state !== 'passed' && round.state !== 'anomaly') continue;
        const times = kinds.map((kind) => round.checks.find((check) => check.kind === kind)?.durationMs);
        if (!times.every((time): time is number => typeof time === 'number' && Number.isFinite(time) && time >= 0))
            continue;
        elapsed += times.reduce((sum, time) => sum + time, 0);
        measured++;
    }
    return measured ? (elapsed / measured / 1000).toFixed(1) + ' s' : '—';
}

async function fetchArtwork(url: string): Promise<{ check: { frames: string[] } }> {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error('Unable to load model artwork');
    return response.json();
}

function Artwork({
    artwork,
    round,
    copy,
    time,
    open,
}: {
    artwork: QualityItem['latestArtwork'];
    round?: QualityRound;
    copy: Copy;
    time: Intl.DateTimeFormat;
    open: (round: QualityRound) => void;
}) {
    const area = useRef<HTMLDivElement>(null);
    const [visible, setVisible] = useState(false);
    const [playing, setPlaying] = useState(false);
    const [frameIndex, setFrameIndex] = useState(0);
    useEffect(() => {
        if (!area.current || typeof IntersectionObserver !== 'function') return;
        const observer = new IntersectionObserver(([entry]) => {
            if (entry?.isIntersecting) {
                setVisible(true);
                observer.disconnect();
            }
        });
        observer.observe(area.current);
        return () => observer.disconnect();
    }, []);
    const { data, error, mutate } = useSWR(
        visible && artwork ? '/api/portal/model-quality/' + encodeURIComponent(artwork.checkId) : null,
        fetchArtwork,
        { revalidateOnFocus: false, shouldRetryOnError: false },
    );
    const frames = data && !error ? pngFrames(data.check.frames) : [];
    const frame = frames[frameIndex % frames.length];
    useEffect(() => {
        if (!playing || frames.length < 2) return;
        const timer = window.setInterval(() => setFrameIndex((index) => (index + 1) % frames.length), 350);
        return () => window.clearInterval(timer);
    }, [playing, frames.length]);
    const missing = Boolean(error || (data && !frame));

    return (
        <section className="grid content-start gap-2 bg-paper-muted/50 p-4 sm:grid-cols-[minmax(0,1fr)_10rem] xl:grid-cols-1">
            <div className="flex flex-wrap content-start items-baseline gap-x-3 gap-y-1 xl:justify-between">
                <h3 className="text-sm font-semibold text-navy">{copy.latestArtwork}</h3>
                {artwork ? (
                    <time dateTime={artwork.scheduledAt} className="text-xs text-muted-ink">
                        {time.format(new Date(artwork.scheduledAt))} · {copy[artwork.source]}
                    </time>
                ) : null}
            </div>
            <div
                ref={area}
                className="overflow-hidden rounded-lg border border-brand-border bg-surface sm:row-span-2 xl:row-span-1"
            >
                {frame ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                        className="aspect-video w-full object-contain"
                        alt={copy.latestArtwork}
                        src={'data:image/png;base64,' + frame}
                        loading="lazy"
                        width={320}
                        height={180}
                    />
                ) : (
                    <div className="flex min-h-28 flex-col items-center justify-center gap-2 px-2 py-4 text-center text-sm text-muted-ink">
                        <ImageIcon size={22} aria-hidden="true" />
                        {!artwork ? copy.noArtwork : null}
                        {artwork && visible && !missing ? <span role="status">{copy.loading}</span> : null}
                        {artwork && missing ? <span>{copy.artworkUnavailable}</span> : null}
                        {artwork && !visible ? (
                            <button
                                type="button"
                                className={'rounded-sm underline ' + FOCUS}
                                onClick={() => setVisible(true)}
                            >
                                {copy.showArtwork}
                            </button>
                        ) : null}
                        {error ? (
                            <button
                                type="button"
                                className={'rounded-sm underline ' + FOCUS}
                                onClick={() => void mutate()}
                            >
                                {copy.refresh}
                            </button>
                        ) : null}
                    </div>
                )}
            </div>
            <div className="flex flex-wrap items-center gap-x-2">
                {frames.length > 1 ? (
                    <Button variant="ghost" size="sm" className="px-1" onClick={() => setPlaying(!playing)}>
                        {playing ? copy.pauseArtwork : copy.playArtwork}
                    </Button>
                ) : null}
                {round ? (
                    <Button variant="ghost" size="sm" className="px-1" onClick={() => open(round)}>
                        {copy.viewRound} <ArrowUpRight size={15} aria-hidden="true" />
                    </Button>
                ) : null}
            </div>
        </section>
    );
}

export function QualityCard({
    items,
    copy,
    asOf,
    time,
    onOpen,
}: {
    items: QualityItem[];
    copy: Copy;
    asOf: string;
    time: Intl.DateTimeFormat;
    onOpen: (item: QualityItem, round: QualityRound, kind?: QualityKind) => void;
}) {
    const headingId = useId();
    const [modelId, setModelId] = useState('');
    const [selectedRoundKey, setSelectedRoundKey] = useState('');
    const item = items.find(({ id }) => id === modelId) ?? items[0];
    if (!item) return null;

    const recent = [...item.rounds].sort((left, right) => Date.parse(right.scheduledAt) - Date.parse(left.scheduledAt));
    const current = slotOf(asOf);
    const slots = Array.from(
        { length: SLOT_COUNT },
        (_, index) => current - (SLOT_COUNT - 1 - index) * QUALITY_SLOT_MS,
    );
    const bySlot = new Map<number, QualityRound[]>();
    for (const round of recent) {
        const slot = slotOf(round.scheduledAt);
        const rounds = bySlot.get(slot) ?? [];
        rounds.unshift(round);
        bySlot.set(slot, rounds);
    }

    const kinds = qualityKinds(item.protocol);
    const latest = recent[0];
    const selectedRound = recent.find((round) => roundKey(round) === selectedRoundKey) ?? latest;
    const artwork = item.latestArtwork;
    const artworkRound = artwork && recent.find((round) => round.checks.some((check) => check.id === artwork.checkId));
    const stats = [
        [copy.passRate, item.passRate === null ? '—' : Math.round(item.passRate) + '%'],
        [copy.completed, item.completed + ' / ' + recent.length],
        [copy.meanDuration, meanDuration(recent, kinds)],
    ];

    return (
        <article
            aria-labelledby={headingId}
            className={`grid min-w-0 overflow-hidden rounded-2xl border border-brand-border bg-surface shadow-card lg:grid-cols-[13rem_minmax(0,1fr)] ${item.protocol === 'messages' ? '' : 'xl:grid-cols-[13rem_minmax(0,1fr)_12rem]'}`}
        >
            <header className="grid content-start gap-4 border-b border-brand-border p-4 sm:p-5 lg:border-r lg:border-b-0">
                <div className="min-w-0 space-y-1">
                    <h2 id={headingId} className="break-words text-lg font-semibold text-navy">
                        <BillingGroupLabel name={item.groupName ?? item.groupLabel} description={item.groupLabel} />
                    </h2>
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-ink">
                        <span className="break-words">{item.modelLabel}</span>
                        <span>{protocolLabel(item.protocol)}</span>
                        <span className="rounded-md bg-paper-muted px-1.5 py-0.5 text-xs">
                            {item.enabled ? copy.monitoring : copy.paused}
                        </span>
                    </p>
                </div>
                {items.length > 1 ? (
                    <label className="flex w-full min-w-0 flex-col gap-1 text-sm font-medium text-ink sm:max-w-64">
                        <span>{copy.chooseModel}</span>
                        <select
                            className={SELECT + ' ' + FOCUS}
                            value={item.id}
                            onChange={(event) => {
                                setModelId(event.target.value);
                                setSelectedRoundKey('');
                            }}
                        >
                            {items.map((option) => (
                                <option key={option.id} value={option.id}>
                                    {option.modelLabel}
                                </option>
                            ))}
                        </select>
                    </label>
                ) : null}
                <dl className="grid grid-cols-2 gap-2 sm:gap-3">
                    <div className="min-w-0 rounded-lg bg-paper-muted px-3 py-2">
                        <dt className="text-sm text-muted-ink">{copy.latest}</dt>
                        <dd className="mt-1">
                            <span
                                className={
                                    'rounded-md px-1.5 py-1 text-xs font-semibold ' +
                                    qualityCell[latest?.state ?? 'unknown'].tone
                                }
                            >
                                {copy.states[latest?.state ?? 'unknown']}
                            </span>
                        </dd>
                    </div>
                    {stats.map(([label, value]) => (
                        <div key={label} className="min-w-0 rounded-lg bg-paper-muted px-3 py-2">
                            <dt className="text-sm text-muted-ink">{label}</dt>
                            <dd className="mt-0.5 text-lg font-semibold tabular-nums text-navy">{value}</dd>
                        </div>
                    ))}
                </dl>
            </header>
            <div className="grid min-w-0 content-start gap-4 p-4 sm:p-5">
                {latest ? (
                    <>
                        <div
                            role="group"
                            aria-label={item.modelLabel + ' · ' + copy.timeline}
                            className="hidden space-y-2 lg:block"
                        >
                            {kinds.map((kind) => (
                                <div key={kind} className="grid gap-1.5">
                                    <span className="text-sm font-medium text-navy">{copy.kinds[kind]}</span>
                                    <div className="grid grid-cols-[repeat(48,minmax(0,1fr))] gap-0.5">
                                        {slots.map((slot) => {
                                            const entries = (bySlot.get(slot) ?? []).flatMap((round) => {
                                                const check = round.checks.find((candidate) => candidate.kind === kind);
                                                return check ? [{ round, check }] : [];
                                            });
                                            return (
                                                <div
                                                    key={slot}
                                                    className="flex min-h-6 min-w-0 flex-col justify-center gap-0.5"
                                                >
                                                    {entries.length ? (
                                                        entries.map(({ round, check }) => {
                                                            const cell = qualityCell[check.state];
                                                            const label = [
                                                                time.format(new Date(round.scheduledAt)),
                                                                copy[round.source],
                                                                copy.kinds[kind],
                                                                copy.states[check.state],
                                                            ].join(' · ');
                                                            return (
                                                                <button
                                                                    key={check.id}
                                                                    type="button"
                                                                    title={label}
                                                                    aria-label={label}
                                                                    className={
                                                                        'min-h-6 w-full rounded-sm text-[10px] font-semibold leading-none ' +
                                                                        cell.tone +
                                                                        ' ' +
                                                                        FOCUS
                                                                    }
                                                                    onClick={() => onOpen(item, round, kind)}
                                                                >
                                                                    {cell.mark}
                                                                </button>
                                                            );
                                                        })
                                                    ) : (
                                                        <span
                                                            aria-hidden="true"
                                                            className="block h-6 rounded-sm bg-paper-muted"
                                                        />
                                                    )}
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                            ))}
                            <div className="flex justify-between text-xs text-muted-ink">
                                <span>{copy.start}</span>
                                <span>{copy.now}</span>
                            </div>
                        </div>
                        <div className="flex flex-wrap items-end gap-2">
                            <label className="flex w-full min-w-0 flex-col gap-1 text-sm font-medium text-ink sm:max-w-xs">
                                {copy.history}
                                <select
                                    className={SELECT + ' ' + FOCUS}
                                    value={roundKey(selectedRound)}
                                    onChange={(event) => setSelectedRoundKey(event.target.value)}
                                >
                                    {recent.map((round) => (
                                        <option key={roundKey(round)} value={roundKey(round)}>
                                            {time.format(new Date(round.scheduledAt))} · {copy[round.source]} ·{' '}
                                            {copy.states[round.state]}
                                        </option>
                                    ))}
                                </select>
                            </label>
                            <Button variant="secondary" onClick={() => onOpen(item, selectedRound)}>
                                {copy.viewRound} <ArrowUpRight size={15} aria-hidden="true" />
                            </Button>
                        </div>
                    </>
                ) : (
                    <p className="text-sm text-muted-ink">{copy.noRounds}</p>
                )}
            </div>
            {item.protocol !== 'messages' ? (
                <div className="border-t border-brand-border lg:col-span-2 xl:col-span-1 xl:border-t-0 xl:border-l">
                    <Artwork
                        key={artwork?.checkId ?? item.id}
                        artwork={artwork}
                        round={artworkRound || undefined}
                        copy={copy}
                        time={time}
                        open={(round) => onOpen(item, round, 'animation')}
                    />
                </div>
            ) : null}
        </article>
    );
}
