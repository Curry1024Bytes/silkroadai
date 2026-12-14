import 'server-only';

import { request } from 'undici';
import { prisma } from '@/lib/db';
import { getEnv } from '@/lib/config';
import { callbackDispatcher } from '@/lib/enterprise/callback-network';
import { createHmac, randomBytes } from 'node:crypto';
import { loadPartnerModelQuotes, listPartnerModelPrices } from './model-pricing';

const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

/** A challenge proves that HTTPS serves this Portal and resolves to this tenant. */
export function signPartnerSiteChallenge(domain: string, tenantId: string, challenge: string, api = false): string {
    return createHmac('sha256', getEnv().ADMIN_TOKEN)
        .update(JSON.stringify([api ? 'partner-api-v1' : 'partner-site-v1', domain, tenantId, challenge]))
        .digest('hex');
}

export async function checkPartnerDomain(domain: string | null, tenantId: string, api = false) {
    if (!domain || !DOMAIN_RE.test(domain)) return false;
    const challenge = randomBytes(16).toString('hex');
    try {
        const result = await request(
            `https://${domain}${api ? '/.well-known/partner-api' : '/api/portal/partner/site-check'}?challenge=${challenge}`,
            {
                dispatcher: callbackDispatcher,
                method: 'HEAD',
                maxRedirections: 0,
                signal: AbortSignal.timeout(3000),
            },
        );
        await result.body.dump();
        return (
            result.statusCode === 204 &&
            result.headers['x-llmroute-partner-site'] === signPartnerSiteChallenge(domain, tenantId, challenge, api)
        );
    } catch {
        return false;
    }
}

export async function getPartnerOnboarding(tenantId: string) {
    const tenant = await prisma.tenant.findUnique({
        where: { id: tenantId },
        select: {
            id: true,
            partner_owner_id: true,
            primary_domain: true,
            brand_name: true,
            logo_url: true,
            primary_color: true,
            support_email: true,
            support_wechat: true,
            signup_enabled: true,
            toonflow_enabled: true,
            toonflow_customer_enabled: true,
            price_revision: true,
        },
    });
    if (!tenant?.partner_owner_id) return null;
    const [domainReady, models, retail] = await Promise.all([
        checkPartnerDomain(tenant.primary_domain, tenant.id),
        listPartnerModelPrices(tenant.id, 'retail').catch(() => []),
        loadPartnerModelQuotes(tenant.id).catch(() => null),
    ]);
    return {
        domain: tenant.primary_domain,
        brandConfigured:
            !tenant.brand_name.endsWith(' 代理站') ||
            Boolean(tenant.logo_url || tenant.support_email || tenant.support_wechat) ||
            Boolean(tenant.primary_color && tenant.primary_color.toLowerCase() !== '#1e3a8a'),
        modelsReady: models.some((model) =>
            model.cells.some((cell) => cell.route_ready && cell.effective_wholesale_ratio != null),
        ),
        retailReady: Boolean(retail?.prices.size),
        domainReady,
        signupEnabled: tenant.signup_enabled,
        studioEnabled: tenant.toonflow_enabled,
        studioCustomerEnabled: tenant.toonflow_customer_enabled,
        priceRevision: tenant.price_revision,
    };
}
