'use client';

import { Select } from '@base-ui/react/select';
import { Check, ChevronDown } from 'lucide-react';
import { BillingGroupLabel } from './BillingGroupLabel';

export interface BillingGroupOption {
    value: string;
    name: string;
    description?: string | null;
    disabled?: boolean;
}

export function BillingGroupSelect({
    value,
    onValueChange,
    options,
    ariaLabel,
    className,
    disabled,
    id,
    name,
    required,
    dark = false,
}: {
    value: string;
    onValueChange: (value: string) => void;
    options: BillingGroupOption[];
    ariaLabel: string;
    className?: string;
    disabled?: boolean;
    id?: string;
    name?: string;
    required?: boolean;
    dark?: boolean;
}) {
    const selected = options.find((option) => option.value === value);
    const surface = dark
        ? 'border-slate-600 bg-slate-800 text-white'
        : 'border-portal-line bg-portal-panel text-portal-ink';
    const highlight = dark ? 'data-highlighted:bg-slate-700' : 'data-highlighted:bg-portal-active';
    return (
        <Select.Root
            value={value}
            onValueChange={(next) => {
                if (next !== null) onValueChange(next);
            }}
            disabled={disabled}
            name={name}
            required={required}
        >
            <Select.Trigger
                id={id}
                aria-label={ariaLabel}
                className={`inline-flex min-h-10 min-w-0 items-center justify-between gap-2 text-left disabled:opacity-50 ${className ?? `rounded-lg border px-3 py-2 text-sm ${surface}`}`}
            >
                <BillingGroupLabel name={selected?.name ?? value} description={selected?.description} />
                <Select.Icon>
                    <ChevronDown size={16} aria-hidden="true" />
                </Select.Icon>
            </Select.Trigger>
            <Select.Portal>
                <Select.Positioner sideOffset={4} align="start" alignItemWithTrigger={false} className="isolate z-50">
                    <Select.Popup
                        className={`max-h-[min(24rem,var(--available-height))] min-w-[var(--anchor-width)] max-w-[min(90vw,32rem)] overflow-y-auto rounded-lg border p-1 text-sm shadow-lg ${surface}`}
                    >
                        {options.map((option) => (
                            <Select.Item
                                key={option.value}
                                value={option.value}
                                label={option.name}
                                disabled={option.disabled}
                                className={`flex min-h-10 cursor-default items-center justify-between gap-3 rounded-md px-3 py-2 outline-none data-disabled:opacity-50 ${highlight}`}
                            >
                                <Select.ItemText>
                                    <BillingGroupLabel name={option.name} description={option.description} />
                                </Select.ItemText>
                                <Select.ItemIndicator>
                                    <Check size={16} aria-hidden="true" />
                                </Select.ItemIndicator>
                            </Select.Item>
                        ))}
                    </Select.Popup>
                </Select.Positioner>
            </Select.Portal>
        </Select.Root>
    );
}
