/**
 * Authenticated route group layout.
 *
 * Single auth gate for /dashboard, /keys, /balance, /usage. Server-side
 * checks the silkroad_session cookie via getCurrentUser; redirects to
 * /login?next=<original> on null. We deliberately do NOT push this into
 * `src/middleware.ts` — Next's middleware runs on the Edge and `prisma` is
 * Node-only. Layout-level guard is good enough; if we later need pre-render
 * blocking we can revisit (W6).
 *
 * Placement note: the route group `(authenticated)` is path-invisible — the
 * URL stays `/dashboard` not `/(authenticated)/dashboard`. We picked this
 * over a `/portal/*` prefix so a future llmroute.club subdomain split
 * doesn't require URL rewrites.
 *
 * W7 P2 visual rebrand
 * --------------------
 * The header stays on one neutral paper surface. Platform branding comes from
 * the transparent plated-gold lockup itself; no separate dark logo panel is
 * introduced. White-label tenants keep the same shell and supply their own
 * logo or text wordmark through BrandLogo.
 */
import type { ReactNode } from 'react';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth/session';
import { fetchResellerStatus } from '@/lib/reseller/fetch-status';
import { BrandLogo } from '@/components/brand/BrandLogo';
import { getCurrentTenant } from '@/lib/tenant/resolve';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { roleAtLeast } from '@/lib/admin/roles';
import { UnverifiedBanner } from './unverified-banner';
import { AnnouncementBanner } from './announcement-banner';
import { getActiveAnnouncements } from '@/lib/announcements/fetch-active';
import { CustomerShell } from './customer-shell';
import { SupportContacts } from '@/components/Footer';
import { getLocale } from '@/lib/i18n/server';
import { pickMessages } from '@/lib/i18n';
import { landingMessages } from '@/lib/i18n/messages/landing';
import { isPartnerApplicant } from '@/lib/order/partner-funding';
import { canCreatePartnerActivation } from '@/lib/order/partner-activation-access';
import { findOpenPartnerActivation } from '@/lib/order/open-partner-activation';
import { getCustomerMenuSettings, isReferralProgramEnabled } from '@/lib/partner-programs';
import { getToonflowConfig, studioPortalOrigin } from '@/lib/toonflow/access';

export const dynamic = 'force-dynamic';

/** Bridge `headers()` → `NextRequest` so we can reuse `getCurrentUser`. Same
 *  pattern used in /login/page.tsx and /pay/page.tsx. */
async function getSessionUser() {
    const h = await headers();
    const cookie = h.get('cookie') || '';
    const req = new NextRequest('http://internal/authenticated', {
        method: 'GET',
        headers: { cookie },
    });
    return getCurrentUser(req);
}

/** Reconstruct the path the user was trying to reach so /login can bounce
 *  them back. `headers()` exposes x-invoke-path during dynamic rendering;
 *  fall back to /dashboard (the canonical landing) when absent. */
async function getRequestedPath(): Promise<string> {
    const h = await headers();
    const path = h.get('x-invoke-path') || h.get('x-matched-path') || h.get('next-url') || '';
    if (path && path.startsWith('/') && !path.startsWith('//')) return path;
    return '/dashboard';
}

export default async function AuthenticatedLayout({ children }: { children: ReactNode }) {
    const user = await getSessionUser();
    if (!user) {
        const next = await getRequestedPath();
        redirect(`/login?next=${encodeURIComponent(next)}`);
    }

    const showUnverifiedBanner = !user.email_verified;
    const tenant = await getCurrentTenant();
    const isPlatformTenant = tenant.id === PLATFORM_TENANT_ID;
    if (!isPlatformTenant && (user.tenant_id !== tenant.id || tenant.status !== 'active')) redirect('/login');
    const studioConfig = getToonflowConfig();
    const studioOrigin = studioConfig && studioPortalOrigin(user, tenant, studioConfig);
    const toonflowMenuVisible =
        !!studioOrigin && new URL(studioOrigin).host === (await headers()).get('host')?.toLowerCase();

    const [{ status: resellerStatus }, showReferralProgram, menuSettings, canOpenPartner, announcements] =
        await Promise.all([
            fetchResellerStatus(user.id),
            isReferralProgramEnabled(),
            getCustomerMenuSettings(),
            isPlatformTenant && isPartnerApplicant(user)
                ? canCreatePartnerActivation(user.id).then(
                      async (canApply) => canApply || !!(await findOpenPartnerActivation(user.id)),
                  )
                : false,
            getActiveAnnouncements(user.tenant_id ?? null),
        ]);
    const partnerMode = roleAtLeast(user.role, 'staff') && !!user.tenant_id && user.tenant_id !== PLATFORM_TENANT_ID;

    return (
        <CustomerShell
            logo={<BrandLogo variant="primary-flat" size={30} imageSize={42} imageMaxWidth={188} />}
            userEmail={user.email}
            userNickname={user.nickname}
            resellerStatus={resellerStatus}
            showReferralProgram={showReferralProgram}
            referralMenuVisible={menuSettings.referralMenuVisible}
            gpuMenuVisible={menuSettings.gpuMenuVisible}
            toonflowMenuVisible={toonflowMenuVisible}
            partnerMode={partnerMode}
            partnerApplication={
                canOpenPartner ? (
                    <Link
                        href="/become-partner"
                        className="whitespace-nowrap text-sm font-medium text-brand-accent hover:underline"
                    >
                        {pickMessages(landingMessages, await getLocale()).header.partner}
                    </Link>
                ) : undefined
            }
            support={
                !isPlatformTenant && (tenant.support_email || tenant.support_wechat) ? (
                    <SupportContacts email={tenant.support_email} wechat={tenant.support_wechat} />
                ) : undefined
            }
            notices={
                <>
                    {showUnverifiedBanner && <UnverifiedBanner email={user.email} />}
                    <AnnouncementBanner items={announcements} />
                </>
            }
        >
            {children}
        </CustomerShell>
    );
}
