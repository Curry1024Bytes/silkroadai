import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const m = vi.hoisted(() => ({
    identity: vi.fn(),
    bindings: vi.fn(),
    policyBinding: vi.fn(),
    admission: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ prisma: { customerPricingBinding: { findMany: m.bindings } } }));
vi.mock('../identity', () => ({ resolveCustomerPricingTokenIdentity: m.identity }));
vi.mock('../token-binding', () => ({ assertCustomerPolicyBindingCurrent: m.policyBinding }));
vi.mock('../admission-lock', () => ({ withCustomerPricingAdmissionLock: m.admission }));

import { rejectUnsupportedCustomerPricingRequest, fetchWithCustomerPricingAdmission } from '../request-guard';

const request = (path = '/v1/chat/completions', headers: Record<string, string> = {}) =>
    new NextRequest(`https://api.example.com${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer sk-test-key', ...headers },
    });

describe('customer pricing request verification', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        m.identity.mockResolvedValue({ tokenId: 1, userId: 'customer', tierKey: 'standard', source: 'customer_key' });
        m.bindings.mockResolvedValue([{ status: 'active' }]);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });
    it('takes the shared admission lock and keeps it until the upstream accepts the call', async () => {
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        let lockHeld = false;
        let releaseFetch!: (r: Response) => void;
        let fetchStarted!: () => void;
        const started = new Promise<void>((resolve) => {
            fetchStarted = resolve;
        });
        const fetchMock = vi.fn(async () => {
            expect(lockHeld).toBe(true);
            fetchStarted();
            return new Promise<Response>((resolve) => {
                releaseFetch = resolve;
            });
        });
        vi.stubGlobal('fetch', fetchMock);
        m.admission.mockImplementation(async (work) => {
            lockHeld = true;
            try {
                return await work(new AbortController().signal);
            } finally {
                lockHeld = false;
            }
        });
        const pending = fetchWithCustomerPricingAdmission(request(), 'http://newapi.test/v1/chat/completions', {
            method: 'POST',
        });
        await started;
        expect(lockHeld).toBe(true);
        expect(m.admission).toHaveBeenCalledTimes(1);
        releaseFetch(new Response('accepted'));
        expect((await pending).status).toBe(200);
        expect(lockHeld).toBe(false);
        m.bindings.mockResolvedValue([{ status: 'applying' }]);
        expect(
            (
                await fetchWithCustomerPricingAdmission(request(), 'http://newapi.test/v1/chat/completions', {
                    method: 'POST',
                })
            ).status,
        ).toBe(503);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('clears the admission timeout at response headers and preserves caller cancellation', async () => {
        vi.useFakeTimers();
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
        m.admission.mockImplementation((work) => work(new AbortController().signal));
        const upstream = new Response('streaming');
        const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => upstream);
        vi.stubGlobal('fetch', fetchMock);
        const caller = new AbortController();
        const response = await fetchWithCustomerPricingAdmission(request(), 'http://newapi.test/v1/chat/completions', {
            method: 'POST',
            signal: caller.signal,
        });
        const signal = fetchMock.mock.calls[0][1].signal;
        vi.advanceTimersByTime(641_000);
        expect(signal?.aborted).toBe(false);
        expect(await response.text()).toBe('streaming');
        caller.abort();
        expect(signal?.aborted).toBe(true);
    });

    it.each(['applying', 'failed', 'restoring', 'unknown'])(
        'rejects ordinary consumption while the binding is %s',
        async (status) => {
            m.bindings.mockResolvedValue([{ status }]);
            const result = await rejectUnsupportedCustomerPricingRequest(request());
            expect(result?.status).toBe(503);
            expect(await result?.json()).toMatchObject({
                error: { code: 'customer_pricing_verification_unavailable' },
            });
            expect(m.bindings).toHaveBeenCalledWith({
                where: { user_id: 'customer', tier_key: 'standard' },
                select: { status: true, billing_mode: true, public_group: true, policy_tier: true },
                take: 2,
            });
        },
    );

    it('allows normal consumption for a verified binding', async () => {
        expect(await rejectUnsupportedCustomerPricingRequest(request())).toBeNull();
    });

    it('verifies the live policy before admitting a direct policy-priced request', async () => {
        const row = {
            status: 'active',
            billing_mode: 'policy',
            public_group: 'standard',
            policy_tier: { models: { 'model-a': { ratio: 0.2 } } },
        };
        m.bindings.mockResolvedValue([row]);
        m.policyBinding.mockResolvedValue(undefined);
        expect(await rejectUnsupportedCustomerPricingRequest(request())).toBeNull();
        expect(m.policyBinding).toHaveBeenCalledWith('customer', row);
        m.policyBinding.mockRejectedValue(new Error('policy changed'));
        expect((await rejectUnsupportedCustomerPricingRequest(request()))?.status).toBe(503);
    });

    it('allows ordinary customers with no pricing binding', async () => {
        m.bindings.mockResolvedValue([]);
        expect(await rejectUnsupportedCustomerPricingRequest(request())).toBeNull();
    });

    it('does not read pricing bindings for unrecognized keys', async () => {
        m.identity.mockResolvedValue(null);
        expect(await rejectUnsupportedCustomerPricingRequest(request())).toBeNull();
        expect(m.bindings).not.toHaveBeenCalled();
    });

    it('rejects ambiguous bindings and verification failures for ordinary requests', async () => {
        m.bindings.mockResolvedValue([{ status: 'active' }, { status: 'active' }]);
        expect((await rejectUnsupportedCustomerPricingRequest(request()))?.status).toBe(503);
        m.identity.mockRejectedValue(new Error('database unavailable'));
        expect((await rejectUnsupportedCustomerPricingRequest(request()))?.status).toBe(503);
    });

    it.each([
        { path: '/v1/chat/completions', auth: 'Bearer sk-test.123-13', body: undefined },
        { path: '/v1/videos/task-1/remix', auth: 'Bearer sk-test', body: undefined },
        { path: '/v1/videos', auth: 'Bearer sk-test', body: { content: [{ type: 'draft_task', id: 'task-1' }] } },
    ])('still rejects native pinned operations for verified customers: $path', async ({ path, auth, body }) => {
        const result = await rejectUnsupportedCustomerPricingRequest(request(path, { authorization: auth }), body);
        expect(result?.status).toBe(400);
        expect(await result?.json()).toMatchObject({
            error: { code: 'customer_pricing_pinned_request_unsupported' },
        });
    });

    it('keeps task polling available while a publication is unverified', async () => {
        const result = await rejectUnsupportedCustomerPricingRequest(
            new NextRequest('https://api.example.com/v1/videos/task-1', {
                headers: { authorization: 'Bearer sk-test' },
            }),
        );
        expect(result).toBeNull();
        expect(m.identity).not.toHaveBeenCalled();
    });

    it('resolves the actual Anthropic and Gemini credentials before verification', async () => {
        await rejectUnsupportedCustomerPricingRequest(request('/v1/messages', { 'x-api-key': 'sk-anthropic' }));
        expect(m.identity).toHaveBeenLastCalledWith('anthropic');
        await rejectUnsupportedCustomerPricingRequest(request('/v1beta/models/gemini:generateContent?key=sk-google'));
        expect(m.identity).toHaveBeenLastCalledWith('google');
    });
});
