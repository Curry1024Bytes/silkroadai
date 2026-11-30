import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

const { getSettings, resolveAdmin, redirect } = vi.hoisted(() => ({
    getSettings: vi.fn(),
    resolveAdmin: vi.fn(),
    redirect: vi.fn((path: string) => {
        throw new Error(`Redirected to ${path}`);
    }),
}));

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({ redirect, useSearchParams: () => new URLSearchParams() }));
vi.mock('@/lib/admin/auth', () => ({ resolveAdmin }));
vi.mock('@/lib/partner-programs', () => ({ getPartnerProgramSettings: getSettings }));

import PartnerProgramsPage from '@/app/admin/(console)/partner-programs/page';

beforeEach(() => {
    vi.clearAllMocks();
});

describe('partner programs settings page', () => {
    it('redirects when superadmin authorization fails before reading settings', async () => {
        resolveAdmin.mockResolvedValue(null);

        await expect(PartnerProgramsPage()).rejects.toThrow('Redirected to /admin');
        expect(resolveAdmin).toHaveBeenCalledWith(expect.anything(), 'superadmin');
        expect(getSettings).not.toHaveBeenCalled();
    });

    it('renders separate controls with independently loaded states', async () => {
        resolveAdmin.mockResolvedValue({ role: 'superadmin' });
        getSettings.mockResolvedValue({
            whiteLabelEnabled: false,
            referralEnabled: true,
            referralMenuVisible: false,
            gpuMenuVisible: true,
        });

        const html = renderToString(await PartnerProgramsPage());
        expect(html).toContain('白标代理');
        expect(html).toContain('邀请赚佣金');
        expect(html).toContain('客户菜单');
        expect(html).toContain('显示「GPU 租赁」');
        expect(html.match(/role="switch"/g)).toHaveLength(4);
        expect(html.match(/<input[^>]+ id="whiteLabelEnabled"[^>]+>/)?.[0]).not.toContain('checked=""');
        expect(html.match(/<input[^>]+ id="referralEnabled"[^>]+>/)?.[0]).toContain('checked=""');
        expect(html.match(/<input[^>]+ id="referralMenuVisible"[^>]+>/)?.[0]).not.toContain('checked=""');
        expect(html.match(/<input[^>]+ id="gpuMenuVisible"[^>]+>/)?.[0]).toContain('checked=""');
    });
});
