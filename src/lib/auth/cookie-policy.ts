export function hostOnlyCookiesEnabled(): boolean {
    return process.env.PORTAL_HOST_ONLY_COOKIES === 'true' && process.env.PORTAL_FLAVOR !== 'seedance-enterprise';
}

export function authCookieName(legacyName: string): string {
    return hostOnlyCookiesEnabled() ? `__Host-${legacyName}` : legacyName;
}
