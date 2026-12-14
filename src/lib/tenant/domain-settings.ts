import { normalizeHost } from './resolve';
import { CUSTOMER_API_BASE_URL } from '@/lib/public-config';
/** CNAME 目标：代理用户在 DNS 服务商配置 CNAME 时填写的目标 */
export const CNAME_TARGET = process.env.PARTNER_CNAME_TARGET ?? 'custom.llmroute.club';
export const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

export function isPlatformDomain(
    domain: string,
    platform: { primary_domain: string | null; domains: string[] } | null,
) {
    const reserved = [
        ...(platform?.domains ?? []),
        platform?.primary_domain,
        CNAME_TARGET,
        'llmroute.club',
        'silkroadai.io',
        new URL(CUSTOMER_API_BASE_URL).hostname,
        process.env.BRAND_COOKIE_DOMAIN,
    ];
    return reserved.some((value) => {
        const host = normalizeHost(value).replace(/^\./, '');
        return host && (domain === host || domain.endsWith(`.${host}`));
    });
}
