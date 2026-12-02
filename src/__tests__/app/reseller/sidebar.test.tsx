/**
 * The sidebar has separate links for white-label partners and referrals.
 *
 * usePathname is mocked because the Sidebar is a client component using
 * next/navigation hooks.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderToString } from 'react-dom/server';

const mockUsePathname = vi.fn();
vi.mock('next/navigation', () => ({
    usePathname: () => mockUsePathname(),
}));

import { Sidebar } from '@/app/(authenticated)/sidebar';

beforeEach(() => {
    mockUsePathname.mockReturnValue('/dashboard');
});

describe('<Sidebar />', () => {
    it('non-reseller (default / no prop) → 邀请赚佣金 entry visible', () => {
        const html = renderToString(<Sidebar />);
        expect(html).toContain('邀请赚佣金');
        expect(html).not.toContain('代理后台');
        // Same href, regardless of label
        expect(html).toContain('href="/reseller"');
        // Existing entries unchanged
        expect(html).toContain('概览');
        expect(html).toContain('API Keys');
    });

    it('resellerStatus=null → same as no prop (邀请赚佣金 entry)', () => {
        const html = renderToString(<Sidebar resellerStatus={null} />);
        expect(html).toContain('邀请赚佣金');
        expect(html).not.toContain('代理后台');
    });

    it('resellerStatus=active → 邀请赚佣金 (not muted)', () => {
        const html = renderToString(<Sidebar resellerStatus="active" />);
        expect(html).toContain('邀请赚佣金');
        expect(html).toContain('data-status="active"');
        // Active is NOT muted (uses standard nav text color)
        expect(html).not.toMatch(/text-minor-ink\/70/);
    });

    it('resellerStatus=suspended → 邀请赚佣金 with muted text', () => {
        const html = renderToString(<Sidebar resellerStatus="suspended" />);
        expect(html).toContain('邀请赚佣金');
        expect(html).toContain('data-status="suspended"');
        // Suspended uses text-minor-ink/70 (grey-out)
        expect(html).toMatch(/text-minor-ink\/70/);
    });

    it('resellerStatus=banned → 邀请赚佣金 with muted text', () => {
        const html = renderToString(<Sidebar resellerStatus="banned" />);
        expect(html).toContain('邀请赚佣金');
        expect(html).toContain('data-status="banned"');
        expect(html).toMatch(/text-minor-ink\/70/);
    });

    it('reseller entry sits between /docs and /gpu in nav order', () => {
        const html = renderToString(<Sidebar resellerStatus="active" />);
        const docsIdx = html.indexOf('文档');
        const resellerIdx = html.indexOf('邀请赚佣金');
        const gpuIdx = html.indexOf('GPU 租赁');
        expect(docsIdx).toBeGreaterThan(-1);
        expect(resellerIdx).toBeGreaterThan(docsIdx);
        expect(gpuIdx).toBeGreaterThan(resellerIdx);
    });

    it('active state highlight on /reseller path', () => {
        mockUsePathname.mockReturnValue('/reseller');
        const html = renderToString(<Sidebar resellerStatus="active" />);
        expect(html).toContain('aria-current="page"');
    });

    it('lists the white-label application and referral program as separate entries', () => {
        const html = renderToString(<Sidebar showPartnerApplication />);
        expect(html).toContain('白标代理');
        expect(html).toContain('href="/become-partner"');
        expect(html).toContain('邀请赚佣金');
        expect(html).toContain('href="/reseller"');
    });

    it('hides new applications and gives existing participants access to their programs', () => {
        const newcomer = renderToString(<Sidebar showReferralProgram={false} />);
        expect(newcomer).not.toContain('href="/reseller"');
        expect(newcomer).not.toContain('href="/become-partner"');

        const existing = renderToString(<Sidebar showReferralProgram={false} resellerStatus="active" partnerMode />);
        expect(existing).toContain('href="/reseller"');
        expect(existing).toContain('href="/partner/dashboard"');
        expect(existing).not.toContain('href="/become-partner"');
    });

    it('consolidates site management in the active settings link for partners', () => {
        mockUsePathname.mockReturnValue('/partner/onboarding');
        const html = renderToString(<Sidebar partnerMode />);

        expect(html.match(/href="\/partner\/onboarding"/g)).toHaveLength(1);
        expect(html).toMatch(/<a[^>]*(?=[^>]*href="\/partner\/onboarding")(?=[^>]*aria-current="page")[^>]*>/);
        expect(html).toContain('站点设置');
        expect(html).not.toContain('href="/partner/domain"');
        expect(html).not.toContain('href="/partner/brand"');
        expect(renderToString(<Sidebar />)).not.toContain('href="/partner/onboarding"');
    });

    it('lets each menu visibility setting work independently for existing referral members', () => {
        const gpuOnly = renderToString(<Sidebar referralMenuVisible={false} resellerStatus="active" />);
        expect(gpuOnly).not.toContain('href="/reseller"');
        expect(gpuOnly).toContain('href="/gpu"');

        const referralOnly = renderToString(<Sidebar gpuMenuVisible={false} resellerStatus="active" />);
        expect(referralOnly).toContain('href="/reseller"');
        expect(referralOnly).not.toContain('href="/gpu"');
    });
});
