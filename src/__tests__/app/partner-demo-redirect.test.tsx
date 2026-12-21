import { beforeEach, describe, expect, it, vi } from 'vitest';

const { redirected, redirectIfDemo, liveRead } = vi.hoisted(() => {
    const redirected = new Error('Redirect to partner demo');
    return {
        redirected,
        redirectIfDemo: vi.fn(async () => {
            throw redirected;
        }),
        liveRead: vi.fn(),
    };
});

vi.mock('@/lib/partner/demo-page', () => ({ redirectIfDemo }));
vi.mock('next/headers', () => ({ headers: liveRead }));
vi.mock('@/lib/admin/auth', () => ({ getAdminUser: liveRead }));
vi.mock('@/lib/tenant/metadata', () => ({ tenantPageTitle: liveRead }));
vi.mock('@/lib/i18n/server', () => ({ getLocale: liveRead, getMessages: liveRead }));
vi.mock('@/lib/db', () => ({
    prisma: {
        user: { count: liveRead, findFirst: liveRead },
        partnerRequestEvent: { findMany: liveRead },
        partnerWithdrawal: { findMany: liveRead },
        channelGroup: { findMany: liveRead },
    },
}));
vi.mock('@/lib/partner/reports', () => ({
    partnerOverview: liveRead,
    customerReport: liveRead,
    customerModels: liveRead,
}));
vi.mock('@/lib/partner/customers', () => ({
    customerBalances: liveRead,
    getPartnerCustomerRecharges: liveRead,
    partnerPageNumber: () => 1,
}));
vi.mock('@/lib/partner/operating-activity', () => ({
    getPartnerOperatingBalance: liveRead,
    listPartnerActivity: liveRead,
    listPartnerFunding: liveRead,
    listUnconfirmedPartnerRequests: liveRead,
    readPartnerActivityFilters: () => ({}),
}));
vi.mock('@/lib/partner/owner-balance-transfer', () => ({ getPartnerOwnerBalanceTransfer: liveRead }));

import Dashboard from '@/app/(authenticated)/partner/dashboard/page';
import Customers from '@/app/(authenticated)/partner/customers/page';
import Earnings from '@/app/(authenticated)/partner/earnings/page';
import Wallet from '@/app/(authenticated)/partner/wallet/page';

beforeEach(() => {
    vi.clearAllMocks();
});

describe('partner demo isolation', () => {
    it.each([
        { tab: 'dashboard', page: Dashboard },
        { tab: 'customers', page: Customers },
        { tab: 'earnings', page: Earnings },
        { tab: 'wallet', page: Wallet },
    ])('redirects $tab before reading any live data', async ({ tab, page }) => {
        await expect(page({ searchParams: Promise.resolve({}) })).rejects.toBe(redirected);
        expect(redirectIfDemo).toHaveBeenCalledExactlyOnceWith(tab);
        expect(liveRead).not.toHaveBeenCalled();
    });
});
