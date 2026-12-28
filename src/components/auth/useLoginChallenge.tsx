'use client';

import { useState } from 'react';
import { FormError } from '@/components/ui/FormError';
import { Label } from '@/components/ui/Label';
import { useMessages } from '@/lib/i18n/client';
import { authMessages } from '@/lib/i18n/messages/auth';
import { TurnstileWidget } from './TurnstileWidget';

export type LoginChallengeProps = {
    requiresHumanVerification?: boolean;
    turnstileSiteKey?: string;
};

// All password login forms share the same endpoint and single-use challenge.
// A refreshed widget must never clear password errors or email verification instructions.
export function useLoginChallenge({
    requiresHumanVerification: required,
    turnstileSiteKey: siteKey,
}: LoginChallengeProps) {
    const m = useMessages(authMessages).loginForm;
    const [token, setToken] = useState('');
    const [version, setVersion] = useState(0);
    const [unavailable, setUnavailable] = useState(false);

    function reset() {
        if (!required) return;
        setToken('');
        setUnavailable(false);
        setVersion((v) => v + 1);
    }

    function errorMessage(code: unknown) {
        if (code === 'human_verification_failed') return m.humanVerificationFailed;
        if (code === 'human_verification_unavailable') return m.humanVerificationUnavailable;
        return null;
    }

    const widget = required ? (
        <div className="pt-1">
            <Label htmlFor="login-human-verification" required>
                {m.humanVerification}
            </Label>
            {siteKey ? (
                <TurnstileWidget
                    action="login"
                    siteKey={siteKey}
                    resetVersion={version}
                    onToken={(value) => {
                        setToken(value);
                        if (value) setUnavailable(false);
                    }}
                    onError={() => {
                        setToken('');
                        setUnavailable(true);
                    }}
                />
            ) : null}
            <FormError>{!siteKey || unavailable ? m.humanVerificationUnavailable : null}</FormError>
        </div>
    ) : null;

    return {
        widget,
        ready: !required || (!!siteKey && !!token && !unavailable),
        fields: required ? { human_token: token } : {},
        reset,
        errorMessage,
    };
}
