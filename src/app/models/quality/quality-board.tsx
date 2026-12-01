'use client';

import { useEffect, useId, useRef, useState } from 'react';
import useSWR from 'swr';
import { Activity, RefreshCw, X } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { FormError } from '@/components/ui/FormError';
import { type Locale, intlLocale, pickMessages } from '@/lib/i18n';
import { qualityMessages } from './messages';

const ENDPOINT = '/api/portal/model-quality';
const SLOT_MS = 60 * 60 * 1000;
const SLOT_COUNT = 24;
const KINDS = ['reasoning', 'animation', 'tool'] as const;
const STATES = ['passed', 'anomaly', 'running', 'queued', 'incomplete', 'skipped', 'unknown'] as const;
type Kind = (typeof KINDS)[number];
type State = (typeof STATES)[number];
type Copy = (typeof qualityMessages)['zh'];
type Check = { id: string; kind: Kind; state: State; durationMs: number | null };
type Round = { scheduledAt: string; state: State; checks: Check[] };
type Item = {
    id: string;
    groupLabel: string;
    modelSlug: string;
    modelLabel: string;
    protocol: string;
    rounds: Round[];
    passRate: number | null;
    completed: number;
    passed: number;
};
type CheckDetail = Check & {
    scheduledAt: string;
    prompt: string | null;
    expected: string | null;
    answer: string | null;
    reason: string | null;
    frames: string[];
};
type QualityData = { asOf?: string; items: Item[] };

const CELL: Record<State, { tone: string; mark: string }> = {
    passed: { tone: 'bg-status-success-bg text-status-success-text', mark: '✓' },
    anomaly: { tone: 'bg-status-error-bg text-status-error-text', mark: '!' },
    running: { tone: 'bg-status-info-bg text-status-info-text', mark: '●' },
    queued: { tone: 'bg-status-info-bg text-status-info-text', mark: '·' },
    incomplete: { tone: 'bg-status-warning-bg text-status-warning-text', mark: '○' },
    skipped: { tone: 'bg-paper-muted text-muted-ink', mark: '–' },
    unknown: { tone: 'bg-paper-muted text-muted-ink', mark: '' },
};
const FOCUS = 'focus-visible:outline-2 focus-visible:outline-brand-accent focus-visible:outline-offset-2';
const SELECT = 'min-h-11 w-full appearance-auto rounded-lg border border-brand-border bg-surface px-3 text-sm text-ink';

async function fetchJson<T>(url: string): Promise<T> {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error('Model quality request failed');
    return response.json();
}

function slotOf(value: string | number) {
    const time = typeof value === 'string' ? Date.parse(value) : value;
    return Math.floor(time / SLOT_MS) * SLOT_MS;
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

function protocolLabel(protocol: string) {
    if (protocol === 'responses') return 'Responses';
    if (protocol === 'chat_completions' || protocol === 'chat') return 'Chat Completions';
    if (protocol === 'messages') return 'Messages';
    return protocol;
}

/** PNGs are returned as base64. Keep their type fixed and never consume markup as a display source. */
function pngFrames(frames: string[]) {
    return frames
        .map((frame) => frame.replace(/^data:image\/png;base64,/, ''))
        .filter((frame) => /^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(frame));
}

function CheckDialog({
    check,
    copy,
    time,
    title,
}: {
    check: Check;
    copy: Copy;
    time: Intl.DateTimeFormat;
    title: string;
}) {
    const { data, error, mutate, isValidating } = useSWR<{ check: CheckDetail }>(
        `${ENDPOINT}/${encodeURIComponent(check.id)}`,
        fetchJson,
        {
            refreshInterval: (current) =>
                current?.check.state === 'queued' || current?.check.state === 'running' ? 30_000 : 0,
        },
    );
    const detail = data?.check;
    const frames = detail ? pngFrames(detail.frames) : [];
    const sections = detail
        ? [
              [copy.reason, detail.reason],
              [copy.prompt, detail.prompt],
              [copy.expected, detail.expected],
              [copy.answer, detail.kind === 'animation' && frames.length > 0 ? null : detail.answer],
          ]
        : [];

    return (
        <>
            <header className="sticky top-0 flex items-start justify-between gap-4 border-b border-brand-border bg-surface p-4 sm:p-5">
                <div className="min-w-0">
                    <h2 className="text-lg font-semibold text-navy">{copy.details}</h2>
                    <p className="mt-1 break-words text-sm text-muted-ink">
                        {title} · {copy.kinds[check.kind]}
                    </p>
                </div>
                <form method="dialog">
                    <Button variant="ghost" type="submit" className="px-3" aria-label={copy.close}>
                        <X size={18} aria-hidden="true" />
                    </Button>
                </form>
            </header>
            <div className="space-y-5 p-4 sm:p-5" aria-busy={isValidating}>
                {error ? (
                    <FormError severity="banner">
                        <span className="grow">{copy.failed}</span>
                        <button
                            type="button"
                            onClick={() => void mutate()}
                            className={`cursor-pointer font-semibold underline ${FOCUS}`}
                        >
                            {copy.refresh}
                        </button>
                    </FormError>
                ) : null}
                {!detail && !error ? <p role="status">{copy.loading}</p> : null}
                {detail ? (
                    <>
                        <div className="flex flex-wrap items-center gap-3 text-sm text-muted-ink">
                            <span
                                className={`rounded-md px-2.5 py-1 font-semibold ${CELL[detail.state]?.tone ?? CELL.unknown.tone}`}
                            >
                                {copy.states[detail.state] ?? copy.states.unknown}
                            </span>
                            <time dateTime={detail.scheduledAt}>{time.format(new Date(detail.scheduledAt))}</time>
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
                        {frames.length > 0 ? (
                            <section>
                                <h3 className="mb-1.5 text-sm font-semibold text-navy">{copy.frames}</h3>
                                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                    {frames.map((frame, index) => (
                                        <figure
                                            key={index}
                                            className="overflow-hidden rounded-lg border border-brand-border"
                                        >
                                            {/* PNG bytes are already available in the fetch response. */}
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
        </>
    );
}

function QualityCard({
    item,
    currentSlot,
    copy,
    time,
    select,
}: {
    item: Item;
    currentSlot: number;
    copy: Copy;
    time: Intl.DateTimeFormat;
    select: (check: Check, title: string) => void;
}) {
    const id = useId();
    // Keep the exact round times in history, including older half-hour slots.
    const recent = [...item.rounds].sort((left, right) => Date.parse(right.scheduledAt) - Date.parse(left.scheduledAt));
    const bySlot = new Map<number, Round[]>();
    for (const round of recent) {
        const slot = slotOf(round.scheduledAt);
        const rounds = bySlot.get(slot) ?? [];
        rounds.unshift(round);
        bySlot.set(slot, rounds);
    }
    const slots = Array.from({ length: SLOT_COUNT }, (_, index) => currentSlot - (SLOT_COUNT - 1 - index) * SLOT_MS);
    const kinds = KINDS.filter(
        (kind) => kind === 'reasoning' || kind === (item.protocol === 'messages' ? 'tool' : 'animation'),
    );
    const [historySlot, setHistorySlot] = useState<string>();
    const mobileRound = recent.find((round) => round.scheduledAt === historySlot) ?? recent[0];
    const selectedChecks = kinds.flatMap((kind) => mobileRound?.checks.find((check) => check.kind === kind) ?? []);
    const title = `${item.groupLabel} · ${item.modelLabel}`;

    return (
        <article
            className="rounded-2xl border border-brand-border bg-surface p-4 shadow-card sm:p-5"
            aria-labelledby={id}
        >
            <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
                <div className="min-w-0">
                    <p className="break-words text-sm font-medium text-muted-ink">{item.groupLabel}</p>
                    <h2 id={id} className="break-words text-lg font-semibold text-navy">
                        {item.modelLabel}
                    </h2>
                    <p className="mt-0.5 break-words text-sm text-muted-ink">
                        {item.modelSlug === item.modelLabel ? null : <code>{item.modelSlug} · </code>}
                        {protocolLabel(item.protocol)}
                    </p>
                </div>
                <dl className="grid grid-cols-3 gap-2 text-sm sm:gap-3">
                    {[
                        [copy.passRate, item.passRate === null ? '—' : `${Math.round(item.passRate)}%`],
                        [copy.completed, `${item.completed} / ${recent.length}`],
                        [copy.passed, item.passed],
                    ].map(([label, value]) => (
                        <div key={label} className="rounded-lg bg-paper-muted px-2.5 py-2 sm:px-3">
                            <dt className="text-muted-ink">{label}</dt>
                            <dd className="mt-0.5 text-lg font-semibold tabular-nums text-navy">{value}</dd>
                        </div>
                    ))}
                </dl>
            </div>

            {recent.length === 0 ? (
                <p className="mt-4 text-sm text-muted-ink">{copy.noRounds}</p>
            ) : (
                <>
                    <div
                        role="group"
                        aria-label={`${title} · ${copy.timeline}`}
                        className="mt-5 hidden space-y-2 lg:block"
                    >
                        {kinds.map((kind) => (
                            <div key={kind} className="grid grid-cols-[8.5rem_minmax(0,1fr)] items-center gap-3">
                                <span className="text-sm font-semibold text-navy">{copy.kinds[kind]}</span>
                                <div className="grid grid-cols-[repeat(24,minmax(0,1fr))] gap-1">
                                    {slots.map((slot) => {
                                        const checks = (bySlot.get(slot) ?? []).flatMap((round) => {
                                            const check = round.checks.find((candidate) => candidate.kind === kind);
                                            return check ? [{ check, scheduledAt: round.scheduledAt }] : [];
                                        });
                                        return checks.length ? (
                                            <div key={slot} className="flex min-w-0 gap-px">
                                                {checks.map(({ check, scheduledAt }) => {
                                                    const { tone, mark } = CELL[check.state] ?? CELL.unknown;
                                                    const label = `${time.format(new Date(scheduledAt))} · ${copy.kinds[kind]} · ${copy.states[check.state]}`;
                                                    return (
                                                        <button
                                                            key={check.id}
                                                            type="button"
                                                            title={label}
                                                            aria-label={label}
                                                            className={`flex h-8 min-w-0 flex-1 cursor-pointer items-center justify-center rounded text-[11px] font-bold hover:brightness-95 ${tone} ${FOCUS}`}
                                                            onClick={() => select(check, title)}
                                                        >
                                                            <span aria-hidden="true">{mark}</span>
                                                        </button>
                                                    );
                                                })}
                                            </div>
                                        ) : (
                                            <span
                                                key={slot}
                                                title={`${time.format(slot)} · ${copy.kinds[kind]} · ${copy.states.unknown}`}
                                                className={`h-8 rounded ${CELL.unknown.tone}`}
                                            />
                                        );
                                    })}
                                </div>
                            </div>
                        ))}
                        <div className="ml-[9.25rem] flex justify-between text-xs text-muted-ink">
                            <span>{copy.start}</span>
                            <span>{copy.cadence}</span>
                            <span>{copy.now}</span>
                        </div>
                    </div>
                    <div className="mt-5 space-y-3">
                        <label className="flex flex-col gap-1.5 text-sm font-medium text-navy sm:max-w-sm">
                            <span>{copy.history}</span>
                            <select
                                className={`${SELECT} ${FOCUS}`}
                                value={mobileRound?.scheduledAt ?? ''}
                                onChange={(event) => setHistorySlot(event.target.value)}
                            >
                                {recent.map((round, index) => (
                                    <option key={round.scheduledAt} value={round.scheduledAt}>
                                        {index === 0 ? `${copy.latest} · ` : ''}
                                        {time.format(new Date(round.scheduledAt))} · {copy.states[round.state]}
                                    </option>
                                ))}
                            </select>
                        </label>
                        {selectedChecks.length ? (
                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                {selectedChecks.map((check) => (
                                    <button
                                        key={check.id}
                                        type="button"
                                        aria-label={`${copy.kinds[check.kind]} · ${copy.states[check.state]} · ${copy.details}`}
                                        className={`flex min-h-11 cursor-pointer flex-wrap items-center justify-between gap-1 rounded-lg border border-brand-border px-3 py-2 text-left text-sm hover:bg-paper-muted ${FOCUS}`}
                                        onClick={() => select(check, title)}
                                    >
                                        <span className="font-semibold text-navy">{copy.kinds[check.kind]}</span>
                                        <span
                                            className={`rounded px-1.5 py-0.5 ${CELL[check.state]?.tone ?? CELL.unknown.tone}`}
                                        >
                                            {copy.states[check.state]}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : (
                            <p className="text-sm text-muted-ink">{copy.noChecks}</p>
                        )}
                    </div>
                </>
            )}
        </article>
    );
}

export function QualityBoard({ locale }: { locale: Locale }) {
    const copy = pickMessages(qualityMessages, locale);
    const { data, error, mutate, isValidating } = useSWR<QualityData>(ENDPOINT, fetchJson, {
        refreshInterval: 30_000,
    });
    const [search, setSearch] = useState('');
    const [selected, setSelected] = useState<{ check: Check; title: string } | null>(null);
    const dialog = useRef<HTMLDialogElement>(null);
    const time = formatTime(locale);
    const items = data?.items ?? [];
    const normalized = search.trim().toLowerCase();
    const filtered = items.filter((item) =>
        `${item.groupLabel} ${item.modelLabel} ${item.modelSlug}`.toLowerCase().includes(normalized),
    );

    function openCheck(check: Check, title: string) {
        setSelected({ check, title });
    }

    useEffect(() => {
        if (selected && dialog.current && !dialog.current.open) dialog.current.showModal();
    }, [selected]);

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
            {items.length > 0 ? (
                <div className="space-y-3">
                    <label className="block max-w-md space-y-1.5 text-sm font-medium text-navy">
                        <span>{copy.search}</span>
                        <Input type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
                    </label>
                    <ul className="hidden flex-wrap gap-2 text-xs lg:flex">
                        {STATES.map((state) => (
                            <li key={state} className={`rounded px-2 py-1 ${CELL[state].tone}`}>
                                {CELL[state].mark ? <span aria-hidden="true">{CELL[state].mark} </span> : null}
                                {copy.states[state]}
                            </li>
                        ))}
                    </ul>
                </div>
            ) : null}
            {data && filtered.length === 0 ? (
                <p
                    role="status"
                    className="rounded-xl border border-brand-border bg-surface p-5 text-sm text-muted-ink"
                >
                    {items.length === 0 ? copy.empty : copy.noMatch}
                </p>
            ) : null}
            {filtered.map((item) => (
                <QualityCard
                    key={item.id}
                    item={item}
                    currentSlot={slotOf(data?.asOf ?? item.rounds.at(-1)?.scheduledAt ?? 0)}
                    copy={copy}
                    time={time}
                    select={openCheck}
                />
            ))}
            <p className="text-sm text-muted-ink">{copy.footnote}</p>
            <dialog
                ref={dialog}
                aria-label={copy.details}
                onClose={() => setSelected(null)}
                className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-3xl overflow-y-auto rounded-xl border border-brand-border bg-surface text-ink shadow-card-strong backdrop:bg-navy-strong/60"
            >
                {selected ? <CheckDialog key={selected.check.id} {...selected} copy={copy} time={time} /> : null}
            </dialog>
        </div>
    );
}
