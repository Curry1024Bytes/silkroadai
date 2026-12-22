'use client';

import Link from 'next/link';
import { Popover } from '@base-ui/react/popover';
import { ChevronDown, ShieldCheck, UserRound } from 'lucide-react';
import { useMessages } from '@/lib/i18n/client';
import { commonMessages } from '@/lib/i18n/messages/common';
import { LogoutButton } from './logout-button';

export function AccountMenu({ userEmail, userNickname }: { userEmail: string; userNickname?: string | null }) {
    const m = useMessages(commonMessages);
    const displayName = userNickname?.trim() || userEmail;
    const initial = displayName.trim().charAt(0).toLocaleUpperCase() || 'U';

    return (
        <Popover.Root>
            <Popover.Trigger
                aria-label={`${m.shell.accountMenu}: ${displayName}`}
                title={userEmail}
                className="flex h-11 min-w-0 items-center gap-2 rounded-lg px-2 text-left text-portal-muted transition-colors hover:bg-portal-soft hover:text-portal-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent/25"
            >
                <span
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand-accent-soft text-xs font-semibold text-brand-accent"
                    aria-hidden="true"
                >
                    {initial}
                </span>
                <span className="hidden max-w-[180px] truncate text-sm sm:inline">{displayName}</span>
                <ChevronDown size={15} strokeWidth={1.8} className="hidden shrink-0 sm:block" aria-hidden="true" />
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Positioner align="end" sideOffset={8} collisionPadding={12} className="z-50">
                    <Popover.Popup className="w-[min(18rem,calc(100vw-1.5rem))] overflow-hidden rounded-xl border border-portal-line bg-portal-panel text-portal-ink shadow-lg">
                        <Popover.Title className="sr-only">{m.shell.accountMenu}</Popover.Title>
                        <div className="border-b border-portal-line px-4 py-3">
                            <p className="m-0 truncate text-sm font-semibold">{displayName}</p>
                            <p className="m-0 mt-1 truncate text-xs text-portal-muted">{userEmail}</p>
                        </div>
                        <nav aria-label={m.shell.accountMenu} className="space-y-1 p-2">
                            <Link
                                href="/settings/profile"
                                className="flex h-10 items-center gap-3 rounded-lg px-3 text-sm text-portal-muted no-underline transition-colors hover:bg-portal-soft hover:text-portal-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent/25"
                            >
                                <UserRound size={17} strokeWidth={1.8} aria-hidden="true" />
                                {m.nav.profile}
                            </Link>
                            <Link
                                href="/settings/security"
                                className="flex h-10 items-center gap-3 rounded-lg px-3 text-sm text-portal-muted no-underline transition-colors hover:bg-portal-soft hover:text-portal-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent/25"
                            >
                                <ShieldCheck size={17} strokeWidth={1.8} aria-hidden="true" />
                                {m.nav.security}
                            </Link>
                            <div className="my-1 border-t border-portal-line" />
                            <LogoutButton menuItem />
                        </nav>
                    </Popover.Popup>
                </Popover.Positioner>
            </Popover.Portal>
        </Popover.Root>
    );
}
