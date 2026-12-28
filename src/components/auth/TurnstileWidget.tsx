'use client';

import { useEffect, useRef } from 'react';

type TurnstileOptions = {
    sitekey: string;
    action: 'register' | 'login';
    callback: (token: string) => void;
    'expired-callback': () => void;
    'error-callback': () => void;
};

type TurnstileApi = {
    render: (container: HTMLElement, options: TurnstileOptions) => string;
    remove: (widgetId: string) => void;
};

declare global {
    interface Window {
        turnstile?: TurnstileApi;
    }
}

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

export function TurnstileWidget({
    siteKey,
    action = 'register',
    resetVersion,
    onToken,
    onError,
}: {
    siteKey: string;
    action?: 'register' | 'login';
    resetVersion: number;
    onToken: (token: string) => void;
    onError: () => void;
}) {
    const containerRef = useRef<HTMLDivElement>(null);
    const callbacksRef = useRef({ onToken, onError });

    useEffect(() => {
        callbacksRef.current = { onToken, onError };
    }, [onToken, onError]);

    useEffect(() => {
        const container = containerRef.current;
        if (!siteKey || !container) return;

        let widgetId: string | null = null;
        let script = document.querySelector<HTMLScriptElement>('script[data-llmroute-turnstile]');
        let createdScript = false;
        const onScriptError = () => callbacksRef.current.onError();

        const render = () => {
            if (widgetId || !window.turnstile) return;
            widgetId = window.turnstile.render(container, {
                sitekey: siteKey,
                action,
                callback: (token) => callbacksRef.current.onToken(token),
                'expired-callback': () => callbacksRef.current.onToken(''),
                'error-callback': () => {
                    callbacksRef.current.onToken('');
                    callbacksRef.current.onError();
                },
            });
        };

        if (window.turnstile) {
            render();
        } else {
            if (!script) {
                script = document.createElement('script');
                script.src = SCRIPT_SRC;
                script.async = true;
                script.defer = true;
                script.dataset.llmrouteTurnstile = 'true';
                createdScript = true;
            }
            script.addEventListener('load', render);
            script.addEventListener('error', onScriptError);
            if (createdScript) document.head.appendChild(script);
        }

        return () => {
            script?.removeEventListener('load', render);
            script?.removeEventListener('error', onScriptError);
            if (widgetId) window.turnstile?.remove(widgetId);
        };
    }, [siteKey, action, resetVersion]);

    return (
        <div
            id={`${action}-human-verification`}
            ref={containerRef}
            className="min-h-[65px]"
            aria-label="Human verification"
        />
    );
}
