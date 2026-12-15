import 'server-only';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { type NextRequest, NextResponse } from 'next/server';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { LOGO_PATH } from '@/lib/partner/logo-policy';
import { readPartnerLogo } from '@/lib/partner/logo-storage';
import { getCustomerBalance } from '@/lib/billing/customer-balance';
import { getOwnedPartnerOperatingBalance, getPartnerOperatingSpend } from '@/lib/partner/operating-activity';
import { STUDIO_COOKIE } from '@/lib/toonflow/access';
import { authenticateStudioSession } from '@/lib/toonflow/grants';
import { resolveGatewayWorkspace } from '@/lib/toonflow/workspace-access';

export const runtime = 'nodejs';

let platformMark: string | undefined;

async function studioLogo(tenant: { id: string; logo_url: string | null }): Promise<string | null> {
    try {
        if (!tenant.logo_url) {
            if (tenant.id !== PLATFORM_TENANT_ID) return null;
            if (!platformMark) {
                const icon = await readFile(join(process.cwd(), 'public/favicon.ico'));
                platformMark = `data:image/x-icon;base64,${icon.toString('base64')}`;
            }
            return platformMark;
        }
        const url = new URL(tenant.logo_url);
        const path = decodeURIComponent(url.pathname);
        if (path.startsWith(LOGO_PATH)) {
            // Managed logos live on the Portal host, which rejects sibling-origin image loads.
            const prefix = `${LOGO_PATH}${tenant.id}/`;
            if (!path.startsWith(prefix)) return null;
            const bytes = await readPartnerLogo(tenant.id, path.slice(prefix.length));
            if (!bytes) return null;
            const icon = await sharp(bytes)
                .resize(160, 160, { fit: 'inside', withoutEnlargement: true })
                .webp()
                .toBuffer();
            return `data:image/webp;base64,${icon.toString('base64')}`;
        }
        return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
    } catch {
        // The account and balance remain usable when a logo is unavailable.
        return null;
    }
}

export async function GET(request: NextRequest) {
    const headers = { 'Cache-Control': 'no-store, must-revalidate' };
    const binding = await resolveGatewayWorkspace(request.headers);
    if (!binding) return new NextResponse(null, { status: 403, headers });
    const userId = binding.userId;

    try {
        const session = request.cookies.get(STUDIO_COOKIE)?.value;
        const account = session && (await authenticateStudioSession(userId, session));
        if (!account || (binding.workspace && binding.workspace.tenant_id !== account.tenant.id))
            return new NextResponse(null, { status: 401, headers });

        const { user, tenant, portalOrigin } = account;
        const logo = studioLogo(tenant);
        const owner = user.role === 'staff' && tenant.partner_owner_id === user.id;
        let balance: { balanceCny: number; spentCny: number; stale: boolean } | null = null;
        try {
            if (owner) {
                const operating = await getOwnedPartnerOperatingBalance(user);
                if (operating?.active) {
                    balance = {
                        balanceCny: Number(operating.availableCny),
                        spentCny: await getPartnerOperatingSpend(tenant.id),
                        stale: false,
                    };
                }
            } else {
                balance = await getCustomerBalance(userId);
            }
        } catch {
            console.warn('[toonflow/account] account balance temporarily unavailable');
        }
        return NextResponse.json(
            {
                user: { email: user.email, nickname: user.nickname },
                brandName: tenant.brand_name,
                brandLogo: await logo,
                brandColor: tenant.primary_color ?? null,
                balanceCny: balance?.balanceCny ?? null,
                spentCny: balance?.spentCny ?? null,
                stale: balance?.stale ?? true,
                currency: 'CNY',
                links: {
                    account: portalOrigin + (owner ? '/partner/dashboard' : '/dashboard'),
                    recharge: portalOrigin + (owner ? '/partner/wallet' : '/pay'),
                    usage: portalOrigin + (owner ? '/partner/earnings' : '/logs'),
                    studio: portalOrigin + '/studio',
                },
            },
            { headers },
        );
    } catch {
        return NextResponse.json({ error: 'account_unavailable' }, { status: 503, headers });
    }
}
