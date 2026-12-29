import { PLATFORM_MONEY } from '@/lib/format/platform-money';
import 'server-only';
import { customerApiOrigin } from '@/lib/partner/api-domain';
import { isPartnerTenant } from '@/lib/partner/group';
import { prisma } from '@/lib/db';
import { BRAND_NAME } from '@/lib/public-config';
import type { PlazaRuntimeConfig } from '@newapi/lib/plaza-runtime';

/** Portal tariffs are already in platform units. Backend display preferences must not reprice them. */
export async function loadPlazaRuntime(tenantId?: string): Promise<PlazaRuntimeConfig> {
    const tenant = isPartnerTenant(tenantId)
        ? await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { brand_name: true } })
        : null;
    return {
        price: 1,
        usd_exchange_rate: PLATFORM_MONEY.rate,
        quota_per_unit: 500000,
        display_in_currency: true,
        quota_display_type: PLATFORM_MONEY.currency,
        custom_currency_symbol: PLATFORM_MONEY.symbol,
        custom_currency_exchange_rate: PLATFORM_MONEY.rate,
        server_address: await customerApiOrigin(tenantId),
        system_name: tenant?.brand_name || BRAND_NAME,
    };
}
