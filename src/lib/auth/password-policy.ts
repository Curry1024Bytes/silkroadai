// bcrypt only uses the first 72 UTF-8 bytes. Keep the browser and server in sync.
export function validNewPassword(password: string) {
    return Array.from(password).length >= 8 && new TextEncoder().encode(password).length <= 72;
}
