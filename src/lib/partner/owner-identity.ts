import 'server-only';

import { createHash, randomBytes } from 'node:crypto';
import type { PartnerOwnerRelayIdentity } from '@prisma/client';
import { withCustomerProvisioningMutex } from '@/lib/auth/customer-provisioning-queue';
import { GATE_OPEN_QUOTA } from '@/lib/billing/newapi-gate';
import { decrypt, encrypt } from '@/lib/crypto';
import { prisma } from '@/lib/db';
import {
    addQuota,
    createUser,
    getUser,
    issueCustomerAccessToken,
    loginNewApiUser,
    searchUser,
} from '@/lib/newapi/client';
import { assignNewPartnerCustomer } from './assign-group';
import { PartnerPricingError } from './errors';
import { partnerOwnerUserGroup } from './group';

const VERIFIED_TTL_MS = 60_000;

function freshIdentity(row: PartnerOwnerRelayIdentity | null) {
    if (
        !row?.newapi_user_id ||
        !row.access_token_ciphertext ||
        row.pat_creation_started ||
        !row.verified_at ||
        Date.now() - row.verified_at.getTime() > VERIFIED_TTL_MS
    )
        return null;
    return { userId: row.newapi_user_id, username: row.username, accessToken: decrypt(row.access_token_ciphertext) };
}

async function requireActiveOwner(tenantId: string, userId: string): Promise<boolean> {
    const tenant = await prisma.tenant.findUnique({
        where: { id: tenantId },
        select: {
            status: true,
            partner_owner: { select: { id: true, status: true, role: true, tenant_id: true } },
        },
    });
    const owner = tenant?.partner_owner;
    if (owner?.id !== userId) return false;
    if (
        tenant?.status !== 'active' ||
        owner.status !== 'active' ||
        owner.tenant_id !== tenantId ||
        owner.role !== 'staff'
    ) {
        throw new PartnerPricingError('代理账号不可用', 403);
    }
    return true;
}

async function provisionIdentity(row: PartnerOwnerRelayIdentity) {
    const password = decrypt(row.password_ciphertext);
    const candidates = await searchUser(row.username, 1, 100);
    const matches = candidates.items.filter((candidate) => candidate.username === row.username);
    if (matches.length > 1) throw new PartnerPricingError('代理内部账号标识冲突', 409);
    if (matches.length === 0) {
        // A lost create response is recovered by reuse of the exact name and stored password.
        await createUser({ username: row.username, password });
    }
    const login = await loginNewApiUser({ username: row.username, password });
    if (
        login.user.username !== row.username ||
        login.user.role !== 1 ||
        !Number.isSafeInteger(login.user.id) ||
        login.user.id <= 0 ||
        (matches[0] && matches[0].id !== login.user.id)
    ) {
        throw new PartnerPricingError('无法确认代理内部账号', 502);
    }

    const userId = login.user.id;
    const publicLink = await prisma.user.findUnique({ where: { newapi_user_id: userId }, select: { id: true } });
    if (publicLink) throw new PartnerPricingError('代理内部账号已关联到个人账户', 409);

    const where = { tenant_id: row.tenant_id };
    const token = await issueCustomerAccessToken({
        session: login.auth,
        userId,
        password,
        onPatCreationStarted: async () => {
            await prisma.partnerOwnerRelayIdentity.update({
                where,
                data: { newapi_user_id: userId, pat_creation_started: true },
            });
        },
        onPatCreationDefinitiveFailure: async () => {
            await prisma.partnerOwnerRelayIdentity.update({ where, data: { pat_creation_started: false } });
        },
    });
    return prisma.partnerOwnerRelayIdentity.update({
        where,
        data: { newapi_user_id: userId, access_token_ciphertext: encrypt(token), pat_creation_started: false },
    });
}

/** Keeps the Portal owner’s ordinary new-api balance and already issued keys separate. */
export async function resolvePartnerOwnerRelayIdentity(tenantId: string, userId: string) {
    if (!(await requireActiveOwner(tenantId, userId))) return null;
    const where = { tenant_id: tenantId };
    const cached = freshIdentity(await prisma.partnerOwnerRelayIdentity.findUnique({ where }));
    if (cached) return cached;

    return withCustomerProvisioningMutex(`partner-owner:${tenantId}`, async () => {
        if (!(await requireActiveOwner(tenantId, userId))) return null;
        const username = `p-${createHash('sha256').update(tenantId).digest('hex').slice(0, 18)}`;
        let row = await prisma.partnerOwnerRelayIdentity.upsert({
            where,
            create: { ...where, username, password_ciphertext: encrypt(randomBytes(14).toString('base64url')) },
            update: {},
        });
        const ready = freshIdentity(row);
        if (ready) return ready;
        if (row.pat_creation_started) throw new PartnerPricingError('代理内部账号凭据待人工核对', 503);
        if (!row.newapi_user_id || !row.access_token_ciphertext) row = await provisionIdentity(row);
        if (!row.newapi_user_id || !row.access_token_ciphertext) {
            throw new PartnerPricingError('代理内部账号凭据未保存', 503);
        }

        const publicLink = await prisma.user.findUnique({
            where: { newapi_user_id: row.newapi_user_id },
            select: { id: true },
        });
        if (publicLink) throw new PartnerPricingError('代理内部账号已关联到个人账户', 409);
        let remote = await getUser(row.newapi_user_id);
        if (remote.username !== row.username || remote.role !== 1 || remote.status !== 1) {
            throw new PartnerPricingError('代理内部账号状态异常', 503);
        }
        if (remote.group !== partnerOwnerUserGroup(tenantId)) {
            await assignNewPartnerCustomer({ tenantId, newapiUserId: row.newapi_user_id, forOwner: true });
            remote = await getUser(row.newapi_user_id);
        }
        if (remote.group !== partnerOwnerUserGroup(tenantId)) {
            throw new PartnerPricingError('代理内部账号未归入运营分组', 503);
        }
        // Native quota on this internal identity only gates relay. Portal records the actual owner expense.
        if (remote.quota < GATE_OPEN_QUOTA / 2) {
            await addQuota({ userId: row.newapi_user_id, quotaDelta: GATE_OPEN_QUOTA, mode: 'override' });
            const funded = await getUser(row.newapi_user_id);
            if (funded.quota < GATE_OPEN_QUOTA / 2) throw new PartnerPricingError('代理内部额度未同步', 503);
        }
        await prisma.partnerOwnerRelayIdentity.update({ where, data: { verified_at: new Date() } });
        return {
            userId: row.newapi_user_id,
            username: row.username,
            accessToken: decrypt(row.access_token_ciphertext),
        };
    });
}
