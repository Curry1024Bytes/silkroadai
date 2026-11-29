import 'server-only';

import { createHash } from 'node:crypto';
import { withCustomerProvisioningMutex } from '@/lib/auth/customer-provisioning-queue';
import { createTokenForCustomer, getTokenKey, listTokensForCustomer, NewApiTokenSchema } from '@/lib/newapi/client';
import { formatTokenForDisplay } from '@/lib/newapi/token-format';
import { PartnerPricingError } from './errors';

const TOKEN_VERIFICATION_TTL_MS = 30_000;
const TOKEN_CACHE_MAX_ENTRIES = 1_000;

const tokenCache = new Map<
    string,
    { tokenId: number; name: string; key: string; createdTime: number; maskedKey: string; validUntil: number }
>();

function freshToken(cacheKey: string) {
    const cached = tokenCache.get(cacheKey);
    if (!cached || cached.validUntil <= Date.now()) return;
    tokenCache.delete(cacheKey);
    tokenCache.set(cacheKey, cached);
    return cached;
}

export async function getPartnerRelayToken(
    auth: { userId: number; accessToken: string },
    group: string,
    model: string,
) {
    const fingerprint = createHash('sha256')
        .update(JSON.stringify([group, model]))
        .digest('hex')
        .slice(0, 20);
    const name = `portal-internal-partner-${fingerprint}`;
    const cacheKey = `${auth.userId}:${fingerprint}`;
    const hit = freshToken(cacheKey);
    if (hit) return hit;
    return withCustomerProvisioningMutex(`partner-relay:${cacheKey}`, async () => {
        const hit = freshToken(cacheKey);
        if (hit) return hit;
        const previous = tokenCache.get(cacheKey);
        tokenCache.delete(cacheKey);

        const find = async () => {
            for (let page = 1; page <= 25; page++) {
                const { items, total } = await listTokensForCustomer(auth, page, 100);
                const token = items.find((item) => item.name === name);
                if (token) return NewApiTokenSchema.parse(token);
                if (page * 100 >= total) return undefined;
            }
            throw new PartnerPricingError('代理内部 Key 列表超出核对上限。', 503);
        };
        let token = await find();
        if (!token) {
            await createTokenForCustomer(auth, {
                name,
                group,
                expired_time: -1,
                unlimited_quota: true,
                model_limits_enabled: true,
                model_limits: model,
            });
            token = await find();
        }
        if (
            !token ||
            token.group !== group ||
            !token.model_limits_enabled ||
            token.model_limits !== model ||
            token.user_id !== auth.userId ||
            token.status !== 1 ||
            !token.unlimited_quota ||
            token.expired_time !== -1 ||
            token.allow_ips?.trim() ||
            token.cross_group_retry ||
            token.auto_groups?.length
        )
            throw new PartnerPricingError('代理内部 Key 未通过核对。', 503);

        // new-api generates the secret on creation. Refresh permissions without revealing an unchanged secret again.
        const unchanged =
            previous?.tokenId === token.id &&
            previous.createdTime === token.created_time &&
            previous.maskedKey === token.key;
        const result = {
            tokenId: token.id,
            name,
            key: unchanged ? previous.key : formatTokenForDisplay(await getTokenKey(auth, token.id)),
            createdTime: token.created_time,
            maskedKey: token.key,
            validUntil: Date.now() + TOKEN_VERIFICATION_TTL_MS,
        };
        if (tokenCache.size >= TOKEN_CACHE_MAX_ENTRIES) {
            const oldest = tokenCache.keys().next();
            if (!oldest.done) tokenCache.delete(oldest.value);
        }
        tokenCache.set(cacheKey, result);
        return result;
    });
}
