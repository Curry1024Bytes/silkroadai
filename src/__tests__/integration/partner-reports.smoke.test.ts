import { randomUUID, randomInt } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { prisma } from '@/lib/db';
import { customerReport, customerModels, partnerOverview } from '@/lib/partner/reports';
import { reportRange } from '@/lib/partner/report-period';
import { getPartnerCustomerRecharges } from '@/lib/partner/customers';
import { listPartnerActivity, readPartnerActivityFilters } from '@/lib/partner/operating-activity';

// Run only against a disposable PostgreSQL instance with the Portal schema.
describe.skipIf(process.env.PARTNER_REPORT_DB_SMOKE !== 'isolated')('partner reporting database', () => {
    it('reconciles signed events with exact customers, recharges, model totals and Beijing buckets', async () => {
        const tenantIds = [randomUUID(), randomUUID()];
        const [tenant, other] = tenantIds;
        const url = new URL(process.env.DATABASE_URL!);
        expect(url.hostname).toBe('127.0.0.1');
        expect(url.pathname).toBe('/partner_metrics');
        expect(['5432', '15432', '']).not.toContain(url.port);
        const now = new Date('2026-12-15T08:30:00Z');
        const today = reportRange({}, 'today', now)!;
        const all = reportRange({}, 'all', now)!;
        const initial = new Date('2026-12-14T15:59:59.999Z');
        const customer = async (id: string, role: 'staff' | 'customer' = 'customer') =>
            (await prisma.user.create({ data: { email: `${randomUUID()}@report.test`, tenant_id: id, role } })).id;
        try {
            await prisma.tenant.createMany({
                data: tenantIds.map((id) => ({ id, brand_name: 'Reports', slug: `reports-${id}` })),
            });
            const alice = await customer(tenant),
                bob = await customer(tenant),
                owner = await customer(tenant, 'staff'),
                foreign = await customer(other);
            const event = async (
                user: string,
                spend: number,
                cost: number,
                kind: string,
                when = now,
                model = 'model-a',
            ) => {
                await prisma.partnerRequest.create({
                    data: {
                        tenant_id: user === foreign ? other : tenant,
                        user_id: user,
                        user_label: 'shared-label',
                        owner_call: user === owner,
                        model,
                        condition: '',
                        group_key: 'test',
                        billing_group: 'test',
                        newapi_user_id: 1,
                        newapi_username: 'test',
                        newapi_token_id: 1,
                        wholesale_ratio: 1,
                        retail_ratio: 1,
                        native_retail_ratio: 1,
                        quota_per_cny: 1,
                        reserved_cny: 0,
                        events: {
                            create: {
                                newapi_log_id: randomInt(100000, 2000000000),
                                kind,
                                quota_delta: 0,
                                retail_cny: spend,
                                wholesale_cny: cost,
                                occurred_at: when,
                            },
                        },
                    },
                });
            };
            await event(alice, 10, 6, 'consume', initial);
            await event(alice, -4, -2.4, 'refund', today.start!);
            await event(alice, 1, 0.4, 'adjustment', now, 'model-b');
            await event(bob, 12, 10, 'consume');
            await event(owner, 0, 7, 'consume');
            await event(foreign, 999, 1, 'consume');
            for (const [index, amount] of [50, 25, 100, 200].entries()) {
                const order = await prisma.order.create({
                    data: {
                        tenant_id: index === 1 ? null : tenant,
                        user_id: alice,
                        amount,
                        rechargeCode: randomUUID(),
                        paymentType: 'fixture',
                        expiresAt: now,
                        paidAt: index === 3 ? initial : now,
                    },
                });
                await prisma.rechargeLog.create({
                    data: {
                        order_id: order.id,
                        user_id: alice,
                        amount,
                        balance_after: amount,
                        balance_before: 0,
                        newapi_quota_added: index === 2 ? null : 100,
                    },
                });
            }
            const summary = await partnerOverview(tenant, today, now);
            expect(summary.summary.profit.toString()).toBe('1');
            expect(summary.summary.self.toString()).toBe('7');
            expect(summary.summary.month.toString()).toBe('5');
            expect(summary.points).toHaveLength(17);
            expect(summary.points[0]).toMatchObject({ label: '2026-12-15 00:00', profit: -1.6 });
            expect(summary.points[1].spend).toBe(0);
            expect(summary.points[16].profit).toBe(2.6);
            const first = await customerReport(tenant, all, { page: 1, size: 1, sort: 'profit' });
            expect(first.total).toBe(2);
            expect(first.rows[0].id).toBe(alice);
            expect(first.totals.profit.toString()).toBe('5');
            expect(first.totals.recharge.toString()).toBe('275');
            expect((await customerReport(tenant, all, { page: 1, size: 1, sort: 'spend' })).rows[0].id).toBe(bob);
            const next = await customerReport(tenant, today, { page: 2, size: 1, sort: 'profit' });
            expect(next.rows[0].profit.toString()).toBe('-1');
            expect(next.totals.recharge.toString()).toBe('75');
            expect((await getPartnerCustomerRecharges(tenant, alice, 1, 10, today))?.total).toBe(2);
            expect((await customerModels(tenant, alice, today)).map((r) => r.profit.toString())).toEqual([
                '0.6',
                '-1.6',
            ]);
            expect(await customerModels(other, alice, all)).toHaveLength(0);
            const results = await listPartnerActivity(
                tenant,
                readPartnerActivityFilters(new URLSearchParams({ customer_id: alice }))!,
            );
            expect(results.total).toBe(3);
            expect(results.totals.profitCny).toBe('3');
            expect(
                (await customerReport(other, all, { page: 1, size: 1, sort: 'profit', customerId: alice })).rows,
            ).toHaveLength(0);
        } finally {
            const where = { tenant_id: { in: tenantIds } };
            await prisma.partnerRequestEvent.deleteMany({ where: { request: where } });
            await prisma.partnerRequest.deleteMany({ where });
            await prisma.rechargeLog.deleteMany({ where: { user: where } });
            await prisma.order.deleteMany({ where: { user: where } });
            await prisma.user.deleteMany({ where });
            await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
        }
    });
});
