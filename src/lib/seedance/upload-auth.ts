import 'server-only';
import { prisma } from '@/lib/db';
import { resolveVerifiedSystemTokenOwner } from '@/lib/newapi/system-token-ownership';
import { formatTokenForDisplay } from '@/lib/newapi/token-format';
import { PORTAL_SELF_V1_BASE } from './tools-proxy-base';

/** Local ownership alone cannot establish whether an API key is still active in new-api. */
export async function activeSeedanceUploadUser(auth: string | null): Promise<string | null> {
    const raw = auth?.match(/^Bearer\s+(\S+)$/i)?.[1].replace(/^sk-/, '');
    if (!raw) return null;
    const token = await prisma.newApiToken.findUnique({
        where: { newapi_token_value: raw },
        select: {
            status: true,
            user: { select: { id: true, status: true, tenant_id: true, tenant: { select: { status: true } } } },
        },
    });
    if (!token) return (await resolveVerifiedSystemTokenOwner(raw, true))?.id ?? null;
    const { user } = token;
    if (token.status !== 'active' || user.status !== 'active' || (user.tenant_id && user.tenant?.status !== 'active'))
        return null;

    // Use the same read-only credential check as the tool's model selector.
    const response = await fetch(`${PORTAL_SELF_V1_BASE}/v1/models`, {
        headers: { Authorization: `Bearer ${formatTokenForDisplay(raw)}` },
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
    });
    if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        return null;
    }
    if (!response.ok || !Array.isArray((await response.json())?.data)) {
        throw new Error('Cannot verify the upload key');
    }
    return user.id;
}
