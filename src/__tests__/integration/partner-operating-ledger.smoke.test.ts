import { randomInt, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleUsageQuery } from '@/app/v1/[...path]/usage';
import { prisma } from '@/lib/db';
import type { NewApiUsageLog } from '@/lib/newapi/client';
import { cnyToQuota } from '@/lib/newapi/quota-units';
import type { PartnerModelPriceQuote } from '@/lib/partner/model-pricing';
import {
    listPartnerActivity,
    listUnconfirmedPartnerRequests,
    readPartnerActivityFilters,
} from '@/lib/partner/operating-activity';
import {
    adjustPartnerOperatingBalance,
    readPartnerOperatingBalanceAdjustments,
} from '@/lib/partner/operating-balance-adjustment';
import {
    applyPartnerRequestLogs,
    recordPartnerUpstreamResponse,
    reservePartnerRequest,
} from '@/lib/partner/operating-ledger';

const queryLogs = vi.hoisted(() => vi.fn());
vi.mock('@/lib/newapi/client', () => ({ queryLogs }));

const tenantIds: string[] = [];
const group = 'pp-ledger-fixture';
const customerQuote: PartnerModelPriceQuote = {
    groupKey: 'ledger-test',
    billingGroup: 'public-ledger-test',
    model: 'ledger-model',
    condition: '',
    basis: 'native',
    shared: false,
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
        originalNewapiTokenId: index + 200,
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
                await prisma.partnerOperatingBalanceAdjustment.deleteMany({ where: { tenant_id: tenantId } });
                await prisma.partnerRequestEvent.deleteMany({ where: { request: { tenant_id: tenantId } } });
                await prisma.partnerRequest.deleteMany({ where: { tenant_id: tenantId } });
                await prisma.tenant.update({ where: { id: tenantId }, data: { partner_owner_id: null } });
                await prisma.user.deleteMany({ where: { tenant_id: tenantId } });
                await prisma.tenant.delete({ where: { id: tenantId } });
            }
            await prisma.$disconnect();
        });

        it('commits one exact balance adjustment and audit entry when two requests share an identifier', async () => {
            const { tenant } = await fixture(100);
            const adjustment = {
                tenantId: tenant.id,
                requestId: randomUUID(),
                direction: 'credit' as const,
                amountCny: new Prisma.Decimal('0.12345678'),
                reason: '确认线下收款',
                operator: 'admin:integration-test',
            };
            const results = await Promise.all([
                adjustPartnerOperatingBalance(adjustment),
                adjustPartnerOperatingBalance(adjustment),
            ]);
            expect(results.filter((result) => 'replayed' in result && result.replayed)).toHaveLength(1);
            await expect(readPartnerOperatingBalanceAdjustments(tenant.id)).resolves.toMatchObject({
                balance_cny: '100.12345678',
                available_cny: '100.12345678',
                adjustments: [
                    {
                        id: adjustment.requestId,
                        direction: 'credit',
                        amount_cny: '0.12345678',
                        before_cny: '100',
                        after_cny: '100.12345678',
                        reason: adjustment.reason,
                        operator: adjustment.operator,
                    },
                ],
            });
            await expect(adjustPartnerOperatingBalance({ ...adjustment, reason: '另一笔款' })).rejects.toMatchObject({
                code: 'request_conflict',
                status: 409,
            });
        });

        it('serializes unique debits and preserves a real request reservation', async () => {
            const { tenant, first } = await fixture(100);
            await reservePartnerRequest({ ...first, estimateCny: 60 });
            const debit = {
                tenantId: tenant.id,
                direction: 'debit' as const,
                amountCny: new Prisma.Decimal('25'),
                reason: '扣减多入余额',
                operator: 'admin:integration-test',
            };
            const results = await Promise.allSettled([
                adjustPartnerOperatingBalance({ ...debit, requestId: randomUUID() }),
                adjustPartnerOperatingBalance({ ...debit, requestId: randomUUID() }),
            ]);
            const failures = results.filter((result) => result.status === 'rejected');
            expect(failures).toHaveLength(1);
            expect(failures[0].reason).toMatchObject({ code: 'insufficient_available', status: 409 });
            const balance = await readPartnerOperatingBalanceAdjustments(tenant.id);
            expect(balance).toMatchObject({
                balance_cny: '75',
                reserved_cny: '60',
                available_cny: '15',
                adjustments: [{ before_cny: '100', after_cny: '75' }],
            });
        });

        it('records a ¥10 customer charge, ¥6 wholesale and ¥4 margin once', async () => {
            const { tenant, first } = await fixture(2_000);
            const id = await reservePartnerRequest({ ...first, estimateCny: 6 });
            const row = await settle(id, consumption(first, 10));
            expect(row.user_id).toBe(first.userId);
            expect(row.original_newapi_token_id).toBe(first.originalNewapiTokenId);
            expect(row.retail_cny.toNumber()).toBe(10);
            expect(row.wholesale_cny.toNumber()).toBe(6);
            expect(row.retail_cny.minus(row.wholesale_cny).toNumber()).toBe(4);
            const balance = await prisma.tenant.findUniqueOrThrow({ where: { id: tenant.id } });
            expect(balance.prepaid_balance_cny.toNumber()).toBe(1_994);
            expect(balance.partner_reserved_cny.toNumber()).toBe(0);
        });

        it('settles a synchronized image request with a verified billed resolution and releases the reservation', async () => {
            const { tenant, first } = await fixture(100);
            const quote: PartnerModelPriceQuote = {
                ...first.quote,
                basis: 'image_resolution',
                policy: true,
                condition: '1k',
                wholesaleRatio: 1 / 3,
                retailRatio: 0.5,
                nativeWholesaleGroupRatio: 0.33333333,
                nativeRetailGroupRatio: 0.5,
                nativeBaseRateCny: 0.3,
                conditionRates: {
                    '1k': {
                        wholesaleRatio: 1 / 3,
                        retailRatio: 0.5,
                        nativeRetailGroupRatio: 0.5,
                        officialRateCny: 0.3,
                    },
                    '2k': {
                        wholesaleRatio: 0.5,
                        retailRatio: 0.75,
                        nativeRetailGroupRatio: 0.75,
                        officialRateCny: 0.4,
                    },
                },
            };
            const actor = { ...first, quote };
            const id = await reservePartnerRequest({ ...actor, estimateCny: 0.2 });
            const log = consumption(actor, 0.15);
            log.other = JSON.stringify({ llmroute_price_condition: '1k', user_group_ratio: 0.5, group_ratio: 0.5 });
            await recordPartnerUpstreamResponse(
                id,
                new Response(null, { headers: { 'x-oneapi-request-id': log.request_id } }),
                false,
            );
            const wrongCondition = {
                ...log,
                other: JSON.stringify({ llmroute_price_condition: '2k', user_group_ratio: 0.5 }),
            };
            await expect(
                applyPartnerRequestLogs({ id, logs: [wrongCondition], taskId: null, done: true }),
            ).rejects.toThrow('price or condition');
            const finish = () => applyPartnerRequestLogs({ id, logs: [log], taskId: null, done: true });
            await Promise.all([finish(), finish()]);
            const settled = await prisma.partnerRequest.findUniqueOrThrow({ where: { id }, include: { events: true } });
            expect(settled.status).toBe('settled');
            expect(settled.wholesale_cny.toNumber()).toBe(0.1);
            expect(settled.retail_cny.toNumber()).toBe(0.15);
            expect(settled.events).toHaveLength(1);
            expect(settled.next_check_at).toBeNull();
            const balance = await prisma.tenant.findUniqueOrThrow({ where: { id: tenant.id } });
            expect(balance.prepaid_balance_cny.toNumber()).toBe(99.9);
            expect(balance.partner_reserved_cny.toNumber()).toBe(0);
        });

        it('reconciles a delivered condition from frozen wholesale and retail rates, including zero-delta final logs', async () => {
            const { tenant, first } = await fixture(100);
            const quote: PartnerModelPriceQuote = {
                ...first.quote,
                basis: 'official_video_token',
                policy: true,
                condition: '480p·none',
                conditionRates: {
                    '480p·none': {
                        wholesaleRatio: 0.12,
                        retailRatio: 0.2,
                        nativeRetailGroupRatio: 0.2,
                        officialRateCny: 46,
                    },
                    '720p·none': {
                        wholesaleRatio: 0.25,
                        retailRatio: 0.5,
                        nativeRetailGroupRatio: 0.4,
                        officialRateCny: 40,
                    },
                },
            };
            const actor = { ...first, quote };
            const id = await reservePartnerRequest({ ...actor, estimateCny: 20 });
            const taskId = 'task_policy_actual_condition';
            const initial = consumption(actor, 10);
            initial.other = JSON.stringify({
                task_id: taskId,
                llmroute_submitted_condition: '480p·none',
                llmroute_submitted_group_ratio: 0.2,
                usage_facts: { resolution: '480p', video_input: 'none' },
                group_ratio: 0.2,
            });
            await recordPartnerUpstreamResponse(
                id,
                new Response(JSON.stringify({ id: taskId }), {
                    headers: { 'content-type': 'application/json', 'x-oneapi-request-id': initial.request_id },
                }),
                true,
            );
            await applyPartnerRequestLogs({ id, logs: [initial], taskId, done: true });
            const provisional = await prisma.partnerRequest.findUniqueOrThrow({ where: { id } });
            expect(provisional.status).not.toBe('settled');
            expect(provisional.wholesale_cny.toNumber()).toBe(6);
            const delivered = {
                ...consumption(actor, 0),
                other: JSON.stringify({
                    task_id: taskId,
                    llmroute_task_settlement: 'settled',
                    group_ratio: 0.4,
                    usage_facts: { resolution: '720p', video_input: 'none' },
                }),
            };
            const badFinal = {
                ...delivered,
                other: JSON.stringify({
                    task_id: taskId,
                    llmroute_task_settlement: 'settled',
                    group_ratio: 0.4,
                    usage_facts: { resolution: '1080p', video_input: 'none' },
                }),
            };
            await expect(
                applyPartnerRequestLogs({ id, logs: [initial, badFinal], taskId, done: true }),
            ).rejects.toThrow('frozen condition');
            const finish = () =>
                applyPartnerRequestLogs({
                    id,
                    logs: [initial, delivered],
                    taskId,
                    done: true,
                    expectedQuota: BigInt(initial.quota),
                });
            await Promise.all([finish(), finish()]);
            const result = await prisma.partnerRequest.findUniqueOrThrow({ where: { id }, include: { events: true } });
            expect(result.status).toBe('settled');
            expect(result.wholesale_cny.toNumber()).toBe(5);
            expect(result.retail_cny.toNumber()).toBe(10);
            expect(result.events).toHaveLength(2);
            const balance = await prisma.tenant.findUniqueOrThrow({ where: { id: tenant.id } });
            expect(balance.prepaid_balance_cny.toNumber()).toBe(95);
            expect(balance.partner_reserved_cny.toNumber()).toBe(0);
        });

        it('settles the original owner price against the shared balance after a price change', async () => {
            const { tenant, owner, first } = await fixture(2_000);
            const initialOwnerQuote = {
                ...owner.quote,
                wholesaleRatio: 0.16,
                retailRatio: 0.16,
                nativeWholesaleGroupRatio: 0.16,
                nativeRetailGroupRatio: 0.16,
            };
            const ownerCall = { ...owner, quote: initialOwnerQuote };
            const ownerRequest = await reservePartnerRequest({ ...ownerCall, estimateCny: 8 });
            const customerRequest = await reservePartnerRequest({ ...first, estimateCny: 6 });
            const reserved = await prisma.tenant.findUniqueOrThrow({ where: { id: tenant.id } });
            expect(reserved.partner_reserved_cny.toNumber()).toBe(14);

            const taskId = 'task_owner_price_snapshot';
            const initial = consumption(ownerCall, 4);
            await recordPartnerUpstreamResponse(
                ownerRequest,
                new Response(JSON.stringify({ id: taskId }), {
                    headers: { 'content-type': 'application/json', 'x-oneapi-request-id': initial.request_id },
                }),
                true,
            );
            await applyPartnerRequestLogs({ id: ownerRequest, logs: [initial], taskId, done: false });

            const changedTenant = await prisma.tenant.update({
                where: { id: tenant.id },
                data: { price_revision: { increment: 1 } },
            });
            const adjusted = { ...consumption(ownerCall, 4), other: JSON.stringify({ task_id: taskId }) };
            const finish = () =>
                applyPartnerRequestLogs({
                    id: ownerRequest,
                    logs: [initial, adjusted],
                    taskId,
                    done: true,
                    expectedQuota: BigInt(cnyToQuota(8)),
                });
            await Promise.all([finish(), finish()]);
            const settled = await prisma.partnerRequest.findUniqueOrThrow({ where: { id: ownerRequest } });
            expect(settled.owner_call).toBe(true);
            expect(Number(settled.wholesale_ratio)).toBe(0.16);
            expect(Number(settled.native_retail_ratio)).toBe(0.16);
            expect(Number(settled.wholesale_cny)).toBe(8);
            expect(Number(settled.retail_cny)).toBe(0);
            await settle(customerRequest, consumption(first, 10));

            const nextOwnerCall = {
                ...ownerCall,
                priceRevision: changedTenant.price_revision,
                quote: {
                    ...initialOwnerQuote,
                    wholesaleRatio: 0.18,
                    retailRatio: 0.18,
                    nativeWholesaleGroupRatio: 0.18,
                    nativeRetailGroupRatio: 0.18,
                },
            };
            const nextRequest = await reservePartnerRequest({ ...nextOwnerCall, estimateCny: 9 });
            const nextSettled = await settle(nextRequest, consumption(nextOwnerCall, 9));
            expect(Number(nextSettled.wholesale_cny)).toBe(9);
            expect(Number(nextSettled.retail_cny)).toBe(0);

            const balance = await prisma.tenant.findUniqueOrThrow({ where: { id: tenant.id } });
            expect(Number(balance.prepaid_balance_cny)).toBe(1_977);
            expect(Number(balance.partner_reserved_cny)).toBe(0);

            const filters = readPartnerActivityFilters(new URLSearchParams());
            if (!filters) throw new Error('Could not construct partner activity filters');
            const activity = await listPartnerActivity(tenant.id, filters);
            expect(activity.total).toBe(4);
            expect(activity.totals).toEqual({ retailCny: '10', wholesaleCny: '23', profitCny: '4' });
            expect(activity.rows.filter((row) => row.request.owner_call).map((row) => Number(row.profit_cny))).toEqual([
                0, 0, 0,
            ]);
        });

        it('keeps two original keys isolated when their customer shares an internal relay token', async () => {
            const { first } = await fixture(2_000);
            await prisma.user.update({
                where: { id: first.userId },
                data: { newapi_user_id: first.newapiUserId, newapi_username: first.newapiUsername },
            });
            const keys = [first.originalNewapiTokenId, first.originalNewapiTokenId + 1];
            const requests = [];
            for (const tokenId of keys) {
                const key = await prisma.newApiToken.create({
                    data: {
                        user_id: first.userId,
                        tier: first.quote.groupKey,
                        newapi_token_id: tokenId,
                        newapi_token_value: randomUUID(),
                        key_alias: `API Key ${tokenId}`,
                    },
                });
                const id = await reservePartnerRequest({ ...first, originalNewapiTokenId: tokenId, estimateCny: 6 });
                const log = { ...consumption(first, 10), request_id: randomUUID().replaceAll('-', '') };
                await settle(id, log);
                requests.push({ key, log });
            }
            queryLogs.mockResolvedValue({ items: requests.map(({ log }) => log), total: requests.length });
            for (const { key, log } of requests) {
                const headers = { authorization: `Bearer sk-${key.newapi_token_value}` };
                const filter = (query: string) =>
                    handleUsageQuery(new NextRequest(`https://api.test/v1/usage${query}`, { headers }));
                const scoped = await filter('?key_only=true');
                expect(scoped.status).toBe(200);
                expect((await scoped.json()).data).toEqual([
                    expect.objectContaining({ request_id: log.request_id, token_name: key.key_alias }),
                ]);
                const account = await filter('');
                expect((await account.json()).data).toHaveLength(2);
            }
        });

        it('lists only overdue requests missing initial charge confirmation', async () => {
            const { tenant, first, second, owner } = await fixture(2_000);
            const pending = await reservePartnerRequest({ ...first, estimateCny: 6 });
            const accepted = await reservePartnerRequest({ ...second, estimateCny: 6 });
            const running = await reservePartnerRequest({ ...owner, estimateCny: 6 });
            const aged = new Date(Date.now() - 180_000);
            const record = (id: string, log: NewApiUsageLog) =>
                recordPartnerUpstreamResponse(
                    id,
                    new Response(null, { headers: { 'x-oneapi-request-id': log.request_id } }),
                    true,
                );
            const acceptedLog = consumption(second, 10);
            await record(accepted, acceptedLog);
            const runningLog = consumption(owner, 2);
            await record(running, runningLog);
            await applyPartnerRequestLogs({ id: running, logs: [runningLog], taskId: 'task_running', done: false });
            await prisma.partnerRequest.updateMany({
                where: { id: { in: [pending, accepted, running] } },
                data: { created_at: aged },
            });

            const result = await listUnconfirmedPartnerRequests(tenant.id, 1, 25);
            expect(result.total).toBe(2);
            expect(result.rows).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ id: pending, newapi_request_id: null }),
                    expect.objectContaining({ id: accepted, newapi_request_id: acceptedLog.request_id }),
                ]),
            );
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
