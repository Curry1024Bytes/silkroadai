import 'server-only';
import type { Tenant } from '@prisma/client';
import { BRAND_NAME, BRAND_SITE_URL } from '@/lib/public-config';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { getCurrentTenant, normalizeHost } from '@/lib/tenant/resolve';

const TITLE_SEPARATORS = [' — ', ' – ', ' | ', ' · ', '—', '–', '|', '·'];

function replacePlatformBrand(title: string, brandName: string) {
    for (const separator of TITLE_SEPARATORS) {
        const prefix = `${BRAND_NAME}${separator}`;
        if (title.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase())) {
            return `${brandName}${title.slice(BRAND_NAME.length)}`;
        }
    }
    for (const separator of TITLE_SEPARATORS) {
        const index = title.lastIndexOf(separator);
        if (
            index >= 0 &&
            title
                .slice(index + separator.length)
                .trim()
                .toLocaleLowerCase() === BRAND_NAME.toLowerCase()
        ) {
            return `${title.slice(0, index)}${separator}${brandName}`;
        }
    }
    return null;
}

function alreadyHasBrandSuffix(title: string, brandName: string) {
    const lowered = title.trim().toLocaleLowerCase();
    if (lowered === brandName.toLocaleLowerCase()) return true;
    return TITLE_SEPARATORS.some((separator) => {
        const index = title.lastIndexOf(separator);
        return (
            index >= 0 &&
            title
                .slice(index + separator.length)
                .trim()
                .toLocaleLowerCase() === brandName.toLocaleLowerCase()
        );
    });
}

/**
 * Keep customer-page titles in the requesting tenant's brand without changing
 * platform titles. Most localized page-title dictionaries end in "— LLmRoute";
 * titles without a platform suffix get the tenant appended.
 */
export function applyTenantBrandToTitle(title: string, tenant: Pick<Tenant, 'id' | 'brand_name'>) {
    if (tenant.id === PLATFORM_TENANT_ID) return title;

    const brandName = tenant.brand_name.trim() || BRAND_NAME;
    const replaced = replacePlatformBrand(title, brandName);
    if (replaced) return replaced;
    if (alreadyHasBrandSuffix(title, brandName)) return title;
    return `${title} — ${brandName}`;
}

export function tenantIconOrigin(tenant: Pick<Tenant, 'primary_domain' | 'domains'>, requestHeaders: Headers): string {
    // Next's tenant resolver keys off Host; use the same authority here rather
    // than trusting a caller-controlled forwarded header to select the icon URL.
    const rawHost = (requestHeaders.get('host') || '').split(',')[0].trim();
    if (!rawHost) return BRAND_SITE_URL;

    const host = normalizeHost(rawHost);
    const tenantHosts = [tenant.primary_domain, ...tenant.domains].map(normalizeHost);
    const isBoundHost = tenantHosts.includes(host);
    const isDevelopmentHost = process.env.NODE_ENV !== 'production' && (host === 'localhost' || host === '127.0.0.1');
    if (!isBoundHost && !isDevelopmentHost) return BRAND_SITE_URL;

    // Bound public domains always use HTTPS, regardless of caller-supplied
    // forwarding headers. Preserve the local dev server port only after URL
    // parsing confirms that the authority really is localhost/127.0.0.1.
    if (!isDevelopmentHost) return `https://${host}`;

    const forwardedProto = (requestHeaders.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
    const protocol = forwardedProto === 'https' ? 'https' : 'http';
    try {
        const url = new URL(`${protocol}://${rawHost}`);
        if (
            normalizeHost(url.hostname) !== host ||
            url.username ||
            url.password ||
            url.pathname !== '/' ||
            url.search ||
            url.hash
        ) {
            return BRAND_SITE_URL;
        }
        return url.origin;
    } catch {
        return BRAND_SITE_URL;
    }
}

export function tenantIconUrl(
    tenant: Pick<Tenant, 'primary_domain' | 'domains' | 'logo_url' | 'updated_at'>,
    requestHeaders: Headers,
    size: 64 | 180,
) {
    const url = new URL('/tenant-icon', tenantIconOrigin(tenant, requestHeaders));
    url.searchParams.set('size', String(size));
    // Give browsers a new URL when the tenant changes its logo without copying
    // an external logo URL (which may contain a signed query) into page metadata.
    url.searchParams.set('v', tenant.updated_at.toISOString());
    return url.toString();
}

export async function tenantPageTitle(title: string) {
    const tenant = await getCurrentTenant();
    return applyTenantBrandToTitle(title, tenant);
}
