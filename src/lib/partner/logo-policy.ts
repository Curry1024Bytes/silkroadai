export const LOGO_MAX_BYTES = 2 * 1024 * 1024;
export const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
export const LOGO_PATH = '/assets/partner-logos/';

export function logoFileError(file: File) {
    if (file.size > LOGO_MAX_BYTES) return 'logo_too_large';
    if (!file.size || !LOGO_TYPES.includes(file.type)) return 'invalid_logo';
    return null;
}
