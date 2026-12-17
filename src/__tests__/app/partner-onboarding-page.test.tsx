import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getCurrentUser, getOwnedPartnerOperatingBalance, getPartnerOnboarding, redirect } = vi.hoisted(() => ({
    getCurrentUser: vi.fn(),
    getOwnedPartnerOperatingBalance: vi.fn(),
    getPartnerOnboarding: vi.fn(),
    redirect: vi.fn((path: string) => {
        throw new Error(`Redirected to ${path}`);
    }),
}));

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({ redirect, useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser }));
vi.mock('@/lib/i18n/server', () => ({ getLocale: async () => 'zh' }));
vi.mock('@/lib/partner/onboarding', () => ({ getPartnerOnboarding }));
vi.mock('@/lib/partner/operating-activity', () => ({ getOwnedPartnerOperatingBalance }));

import PartnerOnboardingPage from '@/app/(authenticated)/partner/onboarding/page';

const owner = { id: 'owner', tenant_id: 'tenant', role: 'staff', status: 'active' };
const newSetup = {
    domain: null,
    domainReady: false,
    brandConfigured: false,
    modelsReady: false,
    retailReady: false,
    signupEnabled: false,
};
const readySetup = {
    ...newSetup,
    domain: 'partner.example.com',
    domainReady: true,
    brandConfigured: true,
    modelsReady: true,
    retailReady: true,
};

beforeEach(() => {
    vi.clearAllMocks();
    getCurrentUser.mockResolvedValue(owner);
    getOwnedPartnerOperatingBalance.mockResolvedValue({ active: true });
    getPartnerOnboarding.mockResolvedValue(newSetup);
});

describe('partner onboarding page', () => {
    it('checks active ownership before reading setup progress', async () => {
        getOwnedPartnerOperatingBalance.mockResolvedValueOnce(null).mockResolvedValueOnce({ active: false });

        await expect(PartnerOnboardingPage()).rejects.toThrow('Redirected to /partner/dashboard');
        await expect(PartnerOnboardingPage()).rejects.toThrow('Redirected to /partner/dashboard');
        expect(getOwnedPartnerOperatingBalance).toHaveBeenCalledWith(owner);
        expect(getPartnerOnboarding).not.toHaveBeenCalled();
    });

    it('puts website domain connection before model preparation for an active owner', async () => {
        const html = renderToStaticMarkup(await PartnerOnboardingPage());

        expect(getPartnerOnboarding).toHaveBeenCalledWith('tenant');
        expect(html).toContain('代理资格已开通');
        expect(html).toContain('站点设置');
        expect(html).toMatch(/<details[^>]* open=""/);
        expect(html).toMatch(/aria-current="step"[^>]*>[\s\S]*?接入网站域名/);
        expect(html).toMatch(/接入网站域名[\s\S]*?准备可售模型[\s\S]*?设置零售价/);
        expect(html).toMatch(/<button[^>]*aria-expanded="true"[^>]*>管理域名/);
        expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*>编辑品牌/);
        expect(html).not.toContain('href="/partner/domain"');
        expect(html).not.toContain('href="/partner/brand"');
        expect(html).toContain('等待平台配置可用模型、计费路由和批发价');
        expect(html).not.toContain('href="/partner/pricing"');
        expect(html).toMatch(/<button[^>]*disabled=""[^>]*>开放注册<\/button>/);
    });

    it('keeps the website domain as the current step while HTTPS is pending', async () => {
        getPartnerOnboarding.mockResolvedValue({
            ...newSetup,
            domain: 'partner.example.com',
            brandConfigured: true,
            modelsReady: true,
        });

        const html = renderToStaticMarkup(await PartnerOnboardingPage());

        expect(html).toContain('域名已绑定，等待平台接通 HTTPS');
        expect(html).toMatch(/aria-current="step"[^>]*>[\s\S]*?接入网站域名/);
        expect(html).toContain('href="/partner/pricing"');
        expect(html).not.toContain('href="https://partner.example.com"');
        expect(html).toMatch(/<button[^>]*disabled=""[^>]*>开放注册<\/button>/);
    });

    it('enables registration only once the storefront and retail pricing are ready', async () => {
        getPartnerOnboarding.mockResolvedValue(readySetup);

        const html = renderToStaticMarkup(await PartnerOnboardingPage());

        expect(html).toContain('至少一个模型的零售价已生效');
        expect(html).not.toMatch(/<details[^>]* open=""/);
        expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*>管理域名/);
        expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*>编辑品牌/);
        expect(html).toContain('href="https://partner.example.com"');
        expect(html).toMatch(/<button(?:(?!disabled="")[^>])*?>开放注册<\/button>/);
    });

    it('allows retail setup and customer registration with the default branding', async () => {
        getPartnerOnboarding.mockResolvedValue({ ...readySetup, brandConfigured: false, retailReady: false });

        const pricing = renderToStaticMarkup(await PartnerOnboardingPage());
        expect(pricing).toContain('使用默认品牌。可自定义站名');
        expect(pricing).toMatch(/aria-current="step"[^>]*>[\s\S]*?设置零售价/);
        expect(pricing).toMatch(/<button[^>]*disabled=""[^>]*>开放注册<\/button>/);

        getPartnerOnboarding.mockResolvedValue({ ...readySetup, brandConfigured: false });
        const html = renderToStaticMarkup(await PartnerOnboardingPage());
        expect(html).toMatch(/<button(?:(?!disabled="")[^>])*?>开放注册<\/button>/);
    });

    it('allows the owner to pause currently open registration if setup readiness changes', async () => {
        getPartnerOnboarding.mockResolvedValue({ ...newSetup, signupEnabled: true });

        const html = renderToStaticMarkup(await PartnerOnboardingPage());

        expect(html).toContain('已开放');
        expect(html).toMatch(/<button(?:(?!disabled="")[^>])*?>暂停注册<\/button>/);
    });
});
