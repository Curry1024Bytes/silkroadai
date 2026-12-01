import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { NextRequest } from 'next/server';
import { ArrowUpRight, Check } from 'lucide-react';
import type { ReactNode } from 'react';
import { getCurrentUser } from '@/lib/auth/session';
import { getLocale } from '@/lib/i18n/server';
import { getPartnerOnboarding } from '@/lib/partner/onboarding';
import { getOwnedPartnerOperatingBalance } from '@/lib/partner/operating-activity';
import { PartnerBrandForm } from '../brand/brand-form';
import { PartnerDomainForm } from '../domain/domain-form';
import { RegistrationControl } from './registration-control';
import { SetupDisclosure } from './setup-disclosure';

export const dynamic = 'force-dynamic';

const copy = {
    zh: {
        title: '白标代理开通进度',
        intro: '接通站点、准备可售模型并设置零售价，随后就可以开放客户注册。',
        dashboard: '代理仪表盘',
        refresh: '刷新进度',
        activation: '开通代理',
        activationDone: '代理资格已开通，开通款已计入运营余额。',
        wallet: '查看运营余额',
        setup: '准备站点和模型',
        domain: '域名与 HTTPS',
        domainMissing: '绑定自有域名并验证 DNS 记录。',
        domainPending: '域名已绑定，等待平台接通 HTTPS。',
        domainReady: 'HTTPS 已接通。',
        editDomain: '域名绑定',
        brand: '站点品牌',
        brandMissing: '可选。你可以自定义站点名称、Logo、主题色和客服联系方式。',
        brandReady: '品牌设置已保存。',
        editBrand: '品牌设置',
        models: '模型与批发价',
        modelsMissing: '等待平台配置可用模型、计费路由和批发价。',
        modelsReady: '至少一个模型已接通计费并配置批发价。',
        retail: '设置零售价',
        retailWaiting: '平台配置好首个模型的批发价后，就可以设置零售价。',
        retailMissing: '为至少一个模型保存零售价。域名接入期间也可以设价。',
        retailReady: '至少一个模型的零售价已生效，可在客户侧模型广场查看。',
        editRetail: '定价设置',
        done: '已完成',
        current: '进行中',
        available: '可设置',
        waiting: '待开始',
        signup: '客户注册',
        signupOpen: '已开放',
        signupClosed: '已关闭',
        signupOpenHint: '客户可在你的代理站自助注册。',
        signupReady: '站点和零售价已就绪。准备营业时，可开放客户注册。',
        signupPending: '域名 HTTPS 接通，且至少一个模型的零售价生效后，可以开放注册。',
        visit: '访问代理站',
    },
    en: {
        title: 'White-label partner setup',
        intro: 'Connect your site, prepare models, and set retail prices before opening customer registration.',
        dashboard: 'Partner dashboard',
        refresh: 'Refresh progress',
        activation: 'Activate partnership',
        activationDone:
            'Your partnership is active and the activation payment has been added to your operating balance.',
        wallet: 'View operating balance',
        setup: 'Prepare your site and models',
        domain: 'Domain and HTTPS',
        domainMissing: 'Connect your own domain and verify its DNS records.',
        domainPending: 'The domain is connected. The platform is setting up HTTPS.',
        domainReady: 'HTTPS is ready.',
        editDomain: 'Manage domain',
        brand: 'Site branding',
        brandMissing: 'Optional. Customize the site name, logo, theme color, and support contact.',
        brandReady: 'Your branding is saved.',
        editBrand: 'Manage branding',
        models: 'Models and wholesale prices',
        modelsMissing: 'The platform is preparing your models, billing routes, and wholesale prices.',
        modelsReady: 'At least one model is ready for billing and has a wholesale price.',
        retail: 'Set retail prices',
        retailWaiting: 'You can set retail prices once the platform prepares a wholesale price for your first model.',
        retailMissing: 'Save a retail price for at least one model. You can do this while HTTPS is being set up.',
        retailReady: 'At least one retail price is live in the customer model catalog.',
        editRetail: 'Manage prices',
        done: 'Completed',
        current: 'In progress',
        available: 'Available',
        waiting: 'Pending',
        signup: 'Customer registration',
        signupOpen: 'Open',
        signupClosed: 'Closed',
        signupOpenHint: 'Customers can register directly on your site.',
        signupReady: 'Your site and retail prices are ready. Open registration when you are ready to launch.',
        signupPending: 'Connect HTTPS and publish at least one retail price to open registration.',
        visit: 'Visit partner site',
    },
} as const;

const actionClass =
    'inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-portal-line bg-portal-panel px-3 text-sm font-medium text-portal-ink transition-colors hover:bg-portal-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-accent';

function WorkflowStep({
    number,
    title,
    done,
    current = false,
    status,
    children,
}: {
    number: number;
    title: string;
    done: boolean;
    current?: boolean;
    status: string;
    children: ReactNode;
}) {
    return (
        <li
            aria-current={current ? 'step' : undefined}
            className={`rounded-xl border bg-portal-panel p-4 sm:p-5 ${current ? 'border-brand-accent' : 'border-portal-line'}`}
        >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <span
                    aria-hidden="true"
                    className={`flex size-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold ${done ? 'bg-status-success-bg text-status-success-text' : current ? 'bg-brand-accent text-white' : 'bg-portal-soft text-portal-muted'}`}
                >
                    {done ? <Check size={16} /> : number}
                </span>
                <h2 className="m-0 text-base font-semibold text-portal-ink">{title}</h2>
                <span className={`text-sm ${done ? 'text-status-success-text' : 'text-portal-muted'}`}>{status}</span>
            </div>
            <div className="mt-3 space-y-3 sm:pl-11">{children}</div>
        </li>
    );
}

function SetupItem({
    title,
    detail,
    editor,
}: {
    title: string;
    detail: ReactNode;
    editor?: { label: string; content: ReactNode };
}) {
    const heading = (
        <div className="min-w-0 flex-1 basis-56">
            <h3 className="text-sm font-medium text-portal-ink">{title}</h3>
            <p className="mt-1 text-sm text-portal-muted">{detail}</p>
        </div>
    );

    return (
        <li className="py-3 first:pt-0 last:pb-0">
            {editor ? (
                <SetupDisclosure label={editor.label} heading={heading}>
                    {editor.content}
                </SetupDisclosure>
            ) : (
                heading
            )}
        </li>
    );
}

export async function generateMetadata() {
    const locale = await getLocale();
    return { title: copy[locale].title };
}

export default async function PartnerOnboardingPage() {
    const h = await headers();
    const user = await getCurrentUser(new NextRequest('http://internal/partner/onboarding', { headers: h }));
    if (!user) redirect('/login?next=%2Fpartner%2Fonboarding');
    if (!user.tenant_id || user.status !== 'active' || user.role !== 'staff') redirect('/dashboard');

    const balance = await getOwnedPartnerOperatingBalance(user);
    if (!balance?.active) redirect('/partner/dashboard');

    const [state, locale] = await Promise.all([getPartnerOnboarding(user.tenant_id), getLocale()]);
    if (!state) redirect('/partner/dashboard');

    const t = copy[locale];
    const setupReady = state.domainReady && state.modelsReady;
    const canOpen = state.domainReady && state.retailReady;
    const retailCurrent = setupReady && !state.retailReady;
    const domainStatus = state.domainReady ? t.domainReady : state.domain ? t.domainPending : t.domainMissing;
    const retailStatus = state.retailReady ? t.retailReady : state.modelsReady ? t.retailMissing : t.retailWaiting;
    const signupStatus = state.signupEnabled ? t.signupOpenHint : canOpen ? t.signupReady : t.signupPending;

    return (
        <section aria-labelledby="onboarding-title" className="mx-auto max-w-3xl space-y-5 px-4 py-6 sm:px-6">
            <header className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h1 id="onboarding-title" className="text-2xl font-bold text-portal-ink">
                        {t.title}
                    </h1>
                    <p className="mt-1 text-sm text-portal-muted">{t.intro}</p>
                </div>
                <a href="/partner/onboarding" className={actionClass}>
                    {t.refresh}
                </a>
            </header>

            <ol className="space-y-3">
                <WorkflowStep number={1} title={t.activation} done status={t.done}>
                    <p className="text-sm text-portal-muted">{t.activationDone}</p>
                    <Link href="/partner/wallet" className={actionClass}>
                        {t.wallet}
                    </Link>
                </WorkflowStep>
                <WorkflowStep
                    number={2}
                    title={t.setup}
                    done={setupReady}
                    current={!setupReady}
                    status={setupReady ? t.done : t.current}
                >
                    <ul className="divide-y divide-portal-line">
                        <SetupItem
                            title={t.domain}
                            detail={
                                <>
                                    {state.domain && (
                                        <span className="mr-2 break-all font-medium text-portal-ink">
                                            {state.domain}
                                        </span>
                                    )}
                                    {domainStatus}
                                </>
                            }
                            editor={{ label: t.editDomain, content: <PartnerDomainForm embedded /> }}
                        />
                        <SetupItem
                            title={t.brand}
                            detail={state.brandConfigured ? t.brandReady : t.brandMissing}
                            editor={{ label: t.editBrand, content: <PartnerBrandForm embedded /> }}
                        />
                        <SetupItem title={t.models} detail={state.modelsReady ? t.modelsReady : t.modelsMissing} />
                    </ul>
                </WorkflowStep>
                <WorkflowStep
                    number={3}
                    title={t.retail}
                    done={state.retailReady}
                    current={retailCurrent}
                    status={
                        state.retailReady
                            ? t.done
                            : retailCurrent
                              ? t.current
                              : state.modelsReady
                                ? t.available
                                : t.waiting
                    }
                >
                    <p className="text-sm text-portal-muted">{retailStatus}</p>
                    {(state.modelsReady || state.retailReady) && (
                        <Link href="/partner/pricing" className={actionClass}>
                            {t.editRetail}
                        </Link>
                    )}
                </WorkflowStep>
            </ol>

            <section className="rounded-xl border border-portal-line bg-portal-panel p-4 sm:p-5">
                <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0 flex-1 basis-64">
                        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                            <h2 className="font-semibold text-portal-ink">{t.signup}</h2>
                            <span
                                className={`text-sm ${state.signupEnabled ? 'text-status-success-text' : 'text-portal-muted'}`}
                            >
                                {state.signupEnabled ? t.signupOpen : t.signupClosed}
                            </span>
                        </div>
                        <p className="mt-1 text-sm text-portal-muted">{signupStatus}</p>
                    </div>
                    <RegistrationControl signupEnabled={state.signupEnabled} canOpen={canOpen} locale={locale} />
                </div>
                {state.domainReady && state.domain && (
                    <a href={`https://${state.domain}`} className={`mt-3 ${actionClass}`}>
                        {t.visit}
                        <ArrowUpRight size={15} aria-hidden="true" />
                    </a>
                )}
            </section>

            <Link href="/partner/dashboard" className={actionClass}>
                {t.dashboard}
            </Link>
        </section>
    );
}
