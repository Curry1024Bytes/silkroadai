import 'server-only';
import { type NextRequest, NextResponse } from 'next/server';
import { getCustomerBalance } from '@/lib/billing/customer-balance';
import { getOwnedPartnerOperatingBalance, getPartnerOperatingSpend } from '@/lib/partner/operating-activity';
import { STUDIO_COOKIE } from '@/lib/toonflow/access';
import { authenticateStudioSession } from '@/lib/toonflow/grants';
import { resolveGatewayWorkspace } from '@/lib/toonflow/workspace-access';

export const runtime = 'nodejs';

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
