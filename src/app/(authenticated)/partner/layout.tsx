/**
 * /partner/* 守门布局：role >= staff AND tenant_id != PLATFORM_TENANT_ID
 * 否则重定向回 /dashboard（普通客户）或 /admin（平台管理员）。
 */
import './partner.css';
import { getLocale } from '@/lib/i18n/server';
import { getDemoPage } from '@/lib/partner/demo-page';
import { switchPartnerView } from '@/app/partner/demo/actions';
import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth/session';
import { roleAtLeast } from '@/lib/admin/roles';

const PLATFORM_TENANT_ID = '00000000-0000-0000-0000-000000000001';

async function getSessionUser() {
    const req = new NextRequest('http://internal/partner', { headers: await headers() });
    return getCurrentUser(req);
}

export default async function PartnerLayout({ children }: { children: React.ReactNode }) {
    const user = await getSessionUser();
    if (!user) redirect('/login');
    if (!roleAtLeast(user.role, 'staff')) redirect('/dashboard');
    if (!user.tenant_id || user.tenant_id === PLATFORM_TENANT_ID) redirect('/admin');
    const demo = await getDemoPage();
    const zh = (await getLocale()) === 'zh';
    return (
        <div className="partner-workspace">
            {demo?.live && demo.info.session && (
                <form
                    action={switchPartnerView.bind(null, 'demo', demo.info.session.seed)}
                    className="partner-panel mb-4 flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm"
                >
                    <strong>{zh ? '当前显示真实账目' : 'Viewing live records'}</strong>
                    <button className="partner-action">{zh ? '返回演示' : 'Back to demo'}</button>
                </form>
            )}
            {children}
        </div>
    );
}
