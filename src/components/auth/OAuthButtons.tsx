'use client';

import { Button } from '@/components/ui/Button';
import { useMessages } from '@/lib/i18n/client';
import { authMessages } from '@/lib/i18n/messages/auth';

export function OAuthButtons({ signup = false }: { signup?: boolean }) {
    const m = useMessages(authMessages).loginForm;
    return (
        <>
            <div className="my-6 flex items-center gap-3">
                <hr className="flex-1 border-0 border-brand-border" />
                <span className="text-xs text-minor-ink">{signup ? m.otherSignup : m.orThirdParty}</span>
                <hr className="flex-1 border-0 border-brand-border" />
            </div>
            <div className="flex flex-col gap-2">
                <Button href="/api/auth/oauth/google/start" variant="secondary" block>
                    {signup ? m.signupGoogle : m.withGoogle}
                </Button>
                <Button href="/api/auth/oauth/github/start" variant="secondary" block>
                    {signup ? m.signupGithub : m.withGithub}
                </Button>
            </div>
        </>
    );
}
