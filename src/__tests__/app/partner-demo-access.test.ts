import { beforeEach, describe, expect, it, vi } from 'vitest';
import { redirectIfDemo } from '@/lib/partner/demo-page';

const { readDemo, demoOwner, redirect, cookies } = vi.hoisted(() => ({
    readDemo: vi.fn(),
    demoOwner: vi.fn(),
    redirect: vi.fn(),
    cookies: vi.fn(async () => ({ get: () => ({ value: 'tenant.42' }) })),
}));

vi.mock('next/headers', () => ({
    headers: async () => new Headers({ cookie: 'partner_live_view=tenant.42' }),
    cookies,
}));
vi.mock('next/navigation', () => ({ redirect }));
vi.mock('@/lib/partner/demo', () => ({ demoOwner, readDemo }));

beforeEach(() => {
    vi.resetAllMocks();
    demoOwner.mockResolvedValue({ tenantId: 'tenant', userId: 'owner' });
});

describe('partner demo routing', () => {
    it.each(['running', 'paused'])('ignores a matching legacy live-view cookie when %s', async (status) => {
        readDemo.mockResolvedValue({ status, session: { seed: 42 } });
        await redirectIfDemo('earnings');
        expect(readDemo).toHaveBeenCalledWith('tenant', 'owner');
        expect(cookies).not.toHaveBeenCalled();
        expect(redirect).toHaveBeenCalledWith('/partner/demo?tab=earnings');
    });

    it.each(['off', 'expired'])('restores the regular route on a fresh visit when %s', async (status) => {
        readDemo.mockResolvedValue({ status, session: null });
        await redirectIfDemo('wallet');
        expect(redirect).not.toHaveBeenCalled();
    });
});
