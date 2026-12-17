'use client';

import { useId, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

export function SetupDisclosure({
    label,
    heading,
    children,
    defaultOpen = false,
}: {
    label: string;
    heading: ReactNode;
    children: ReactNode;
    defaultOpen?: boolean;
}) {
    const panelId = useId();
    const [state, setState] = useState<'initial' | 'open' | 'closed'>(defaultOpen ? 'open' : 'initial');
    const open = state === 'open';

    return (
        <>
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                {heading}
                <button
                    type="button"
                    aria-expanded={open}
                    aria-controls={panelId}
                    onClick={() => setState(open ? 'closed' : 'open')}
                    className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-portal-line bg-portal-panel px-3 text-sm font-medium text-portal-ink transition-colors hover:bg-portal-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-accent"
                >
                    {label}
                    <ChevronDown aria-hidden="true" size={16} className={open ? 'rotate-180' : undefined} />
                </button>
            </div>
            <div
                id={panelId}
                hidden={!open}
                className="mt-3 min-w-0 rounded-lg border border-portal-line bg-portal-canvas p-3 sm:p-4"
            >
                {state !== 'initial' && children}
            </div>
        </>
    );
}
