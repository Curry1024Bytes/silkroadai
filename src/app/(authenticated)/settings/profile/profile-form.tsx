'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { useMessages } from '@/lib/i18n/client';
import { profileMessages } from '@/lib/i18n/messages/profile';

export function ProfileForm({ email, initialNickname }: { email: string; initialNickname: string | null }) {
    const m = useMessages(profileMessages);
    const router = useRouter();
    const [nickname, setNickname] = useState(initialNickname ?? '');
    const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

    async function save(event: React.FormEvent<HTMLFormElement>) {
        event.preventDefault();
        setState('saving');
        try {
            const response = await fetch('/api/user/profile', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ nickname: nickname.trim() }),
            });
            const data = (await response.json().catch(() => null)) as { ok?: boolean; nickname?: string | null } | null;
            if (!response.ok || data?.ok !== true || (data.nickname !== null && typeof data.nickname !== 'string')) {
                setState('error');
                return;
            }
            setNickname(data.nickname ?? '');
            setState('saved');
            router.refresh();
        } catch {
            setState('error');
        }
    }

    return (
        <Card className="mt-5 max-w-xl p-5 sm:p-7">
            <form onSubmit={save} className="space-y-5">
                <div>
                    <Label htmlFor="profile-nickname">{m.nickname}</Label>
                    <Input
                        id="profile-nickname"
                        name="nickname"
                        value={nickname}
                        onChange={(event) => {
                            setNickname(event.target.value);
                            setState('idle');
                        }}
                        maxLength={64}
                        autoComplete="nickname"
                        aria-describedby="profile-nickname-hint"
                    />
                    <p id="profile-nickname-hint" className="mt-2 text-xs text-muted-ink">
                        {m.nicknameHint}
                    </p>
                </div>
                <div>
                    <Label htmlFor="profile-email">{m.email}</Label>
                    <Input id="profile-email" value={email} readOnly aria-describedby="profile-email-hint" />
                    <p id="profile-email-hint" className="mt-2 text-xs text-muted-ink">
                        {m.emailHint}
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                    <Button type="submit" loading={state === 'saving'}>
                        {state === 'saving' ? m.saving : m.save}
                    </Button>
                    {state === 'saved' && (
                        <p role="status" className="m-0 text-sm text-status-success-text">
                            {m.saved}
                        </p>
                    )}
                    {state === 'error' && (
                        <p role="alert" className="m-0 text-sm text-status-error-text">
                            {m.failure}
                        </p>
                    )}
                </div>
            </form>
        </Card>
    );
}
