import { randomInt, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import type { NewApiUsageLog } from '@/lib/newapi/client';
import { cnyToQuota } from '@/lib/newapi/quota-units';
import type { PartnerModelPriceQuote } from '@/lib/partner/model-pricing';
import {
    applyPartnerRequestLogs,
    recordPartnerUpstreamResponse,
    reservePartnerRequest,
} from '@/lib/partner/operating-ledger';

const tenantIds: string[] = [];
const group = 'pp-ledger-fixture';
const customerQuote: PartnerModelPriceQuote = {
    groupKey: 'ledger-test',
    billingGroup: 'public-ledger-test',
    model: 'ledger-model',
    condition: '',
    basis: 'native',
    wholesaleRatio: 0.12,
    retailRatio: 0.2,
    nativeWholesaleGroupRatio: 0.12,
    nativeRetailGroupRatio: 0.2,
    publicGroupRatio: 0.3,
    channelIds: [1],
    officialRateCny: null,
    nativeBaseRateCny: null,
    basePrices: [],
};

async function fixture(balance: number) {
    const tenant = await prisma.tenant.create({
        data: { slug: `ledger-test-${randomUUID()}`, brand_name: 'Ledger test', prepaid_balance_cny: balance },
    });
    tenantIds.push(tenant.id);
    const createUser = async (role: 'staff' | 'customer') => {
        const email = `${randomUUID()}@ledger.test`;
        return prisma.user.create({ data: { email, role, tenant_id: tenant.id } });
    };
    const [owner, first, second] = await Promise.all([
        createUser('staff'),
        createUser('customer'),
        createUser('customer'),
    ]);
    await prisma.tenant.update({ where: { id: tenant.id }, data: { partner_owner_id: owner.id } });
    const prepare = (user: typeof owner, index: number) => ({
        tenantId: tenant.id,
        userId: user.id,
        userLabel: user.email,
        newapiUserId: index,
        newapiUsername: `ledger-user-${index}`,
        newapiTokenId: index + 100,
        newapiTokenName: `ledger-token-${index}`,
        billingGroup: group,
        ownerCall: user.id === owner.id,
        priceRevision: tenant.price_revision,
        quote:
            user.id === owner.id
                ? {
                      ...customerQuote,
                      retailRatio: customerQuote.wholesaleRatio,
                      nativeRetailGroupRatio: customerQuote.nativeWholesaleGroupRatio,
                  }
                : customerQuote,
    });
    return { tenant, owner: prepare(owner, 1), first: prepare(first, 2), second: prepare(second, 3) };
}

function consumption(
    input: Omit<Parameters<typeof reservePartnerRequest>[0], 'estimateCny'>,
    cny: number,
): NewApiUsageLog {
    return {
        id: randomInt(1, 2 ** 31 - 1),
        user_id: input.newapiUserId,
        created_at: Math.floor(Date.now() / 1_000),
        type: 2,
        content: '',
        username: input.newapiUsername,
        token_name: input.newapiTokenName,
        model_name: input.quote.model,
        quota: cnyToQuota(cny),
        prompt_tokens: 0,
        completion_tokens: 0,
        use_time: 1,
        is_stream: false,
        channel: 1,
        token_id: input.newapiTokenId,
        group,
        other: JSON.stringify({ user_group_ratio: input.quote.nativeRetailGroupRatio }),
        request_id: randomUUID(),
    };
}

async function settle(id: string, log: NewApiUsageLog) {
    await recordPartnerUpstreamResponse(
        id,
        new Response(null, { headers: { 'x-oneapi-request-id': log.request_id } }),
        false,
    );
    const finish = () => applyPartnerRequestLogs({ id, logs: [log], taskId: null, done: true });
    await Promise.all([finish(), finish()]);
    const row = await prisma.partnerRequest.findUniqueOrThrow({ where: { id }, include: { events: true } });
    expect(row.status).toBe('settled');
    expect(row.events).toHaveLength(1);
    expect(row.events[0].newapi_log_id).toBe(log.id);
    return row;
}

describe.skipIf(process.env.PARTNER_FUNDING_DB_SMOKE !== 'isolated')(
    'partner operating ledger PostgreSQL transactions',
    () => {
        afterEach(async () => {
            for (const tenantId of tenantIds.splice(0)) {
                await prisma.partnerRequestEvent.deleteMany({ where: { request: { tenant_id: tenantId } } });
                await prisma.partnerRequest.deleteMany({ where: { tenant_id: tenantId } });
                await prisma.tenant.update({ where: { id: tenantId }, data: { partner_owner_id: null } });
                await prisma.user.deleteMany({ where: { tenant_id: tenantId } });
                await prisma.tenant.delete({ where: { id: tenantId } });
            }
            await prisma.$disconnect();
        });

        it('records a ¥10 customer charge, ¥6 wholesale and ¥4 margin once', async () => {
            const { tenant, first } = await fixture(2_000);
            const id = await reservePartnerRequest({ ...first, estimateCny: 6 });
            const row = await settle(id, consumption(first, 10));
            expect(row.user_id).toBe(first.userId);
            expect(row.retail_cny.toNumber()).toBe(10);
            expect(row.wholesale_cny.toNumber()).toBe(6);
            expect(row.retail_cny.minus(row.wholesale_cny).toNumber()).toBe(4);
            const balance = await prisma.tenant.findUniqueOrThrow({ where: { id: tenant.id } });
            expect(balance.prepaid_balance_cny.toNumber()).toBe(1_994);
            expect(balance.partner_reserved_cny.toNumber()).toBe(0);
        });

        it('collects the actual cost of an accepted request when it exceeds the reservation', async () => {
            const { tenant, owner, first, second } = await fixture(5);
            const id = await reservePartnerRequest({ ...first, estimateCny: 4 });
            const row = await settle(id, consumption(first, 10));
            expect(row.wholesale_cny.toNumber()).toBe(6);
            const balance = await prisma.tenant.findUniqueOrThrow({ where: { id: tenant.id } });
            expect(balance.prepaid_balance_cny.toNumber()).toBe(-1);
            expect(balance.partner_reserved_cny.toNumber()).toBe(0);
            for (const actor of [owner, first, second]) {
                await expect(reservePartnerRequest({ ...actor, estimateCny: 1 })).rejects.toMatchObject({
                    status: 402,
                });
            }
        });

        it('serializes reservations by two customers and shares the balance with the owner', async () => {
            const { tenant, owner, first, second } = await fixture(6);
            const customers = [first, second];
            const results = await Promise.allSettled(
                customers.map((customer) => reservePartnerRequest({ ...customer, estimateCny: 6 })),
            );
            const chargedIndex = results.findIndex((result) => result.status === 'fulfilled');
            const charged = results[chargedIndex];
            const denied = results[1 - chargedIndex];
            expect(charged).toMatchObject({ status: 'fulfilled' });
            expect(denied).toMatchObject({ status: 'rejected', reason: { status: 402 } });
            if (charged?.status !== 'fulfilled') throw new Error('No partner reservation was accepted');
            await expect(reservePartnerRequest({ ...owner, estimateCny: 1 })).rejects.toMatchObject({ status: 402 });
            await settle(charged.value, consumption(customers[chargedIndex], 10));
            for (const actor of [owner, first, second]) {
                await expect(reservePartnerRequest({ ...actor, estimateCny: 1 })).rejects.toMatchObject({
                    status: 402,
                });
            }

            await prisma.tenant.update({ where: { id: tenant.id }, data: { prepaid_balance_cny: { increment: 5 } } });
            const ownerRequest = await reservePartnerRequest({ ...owner, estimateCny: 2 });
            const charge = await settle(ownerRequest, consumption(owner, 2));
            expect(charge.user_id).toBe(owner.userId);
            expect(charge.owner_call).toBe(true);
            expect(charge.wholesale_cny.toNumber()).toBe(2);
            expect(charge.retail_cny.toNumber()).toBe(0);
            const balance = await prisma.tenant.findUniqueOrThrow({ where: { id: tenant.id } });
            expect(balance.prepaid_balance_cny.toNumber()).toBe(3);
            expect(balance.partner_reserved_cny.toNumber()).toBe(0);
        });
    },
);
