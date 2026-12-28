import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyTurnstileToken } from '@/lib/auth/turnstile';

describe('Turnstile challenge', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });
    it('fails closed without configuration and on network failure', async () => {
        vi.stubEnv('TURNSTILE_SECRET_KEY', '');
        const fetchMock = vi.fn().mockRejectedValue(new Error('offline'));
        vi.stubGlobal('fetch', fetchMock);
        expect(await verifyTurnstileToken('test', null, 'llmroute.club')).toEqual({
            ok: false,
            reason: 'not_configured',
        });
        expect(fetchMock).not.toHaveBeenCalled();
        vi.stubEnv('TURNSTILE_SECRET_KEY', 'unit-test');
        expect(await verifyTurnstileToken('test', null, 'llmroute.club')).toEqual({ ok: false, reason: 'unavailable' });
    });
    it.each([
        [true, 'register', 'llmroute.club', true],
        [true, 'login', 'llmroute.club', false],
        [true, 'register', 'other.example.com', false],
        [false, 'register', 'llmroute.club', false],
    ] as const)('validates success=%s, action=%s, hostname=%s', async (success, action, hostname, ok) => {
        vi.stubEnv('TURNSTILE_SECRET_KEY', 'unit-test');
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ success, action, hostname })));
        expect((await verifyTurnstileToken('test', '203.0.113.7', 'llmroute.club')).ok).toBe(ok);
    });

    it.each([
        ['register', 'llmroute.club'],
        ['login', 'other.example.com'],
    ])('rejects a mismatched login proof: %s on %s', async (action, hostname) => {
        vi.stubEnv('TURNSTILE_SECRET_KEY', 'unit-test');
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ success: true, action, hostname })));
        expect(await verifyTurnstileToken('test', null, 'llmroute.club', 'login')).toEqual({
            ok: false,
            reason: 'invalid',
        });
    });

    it('accepts a successful login action when login is the expected action', async () => {
        vi.stubEnv('TURNSTILE_SECRET_KEY', 'unit-test');
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue(Response.json({ success: true, action: 'login', hostname: 'llmroute.club' })),
        );
        expect(await verifyTurnstileToken('test', '203.0.113.7', 'llmroute.club', 'login')).toEqual({ ok: true });
    });
});
