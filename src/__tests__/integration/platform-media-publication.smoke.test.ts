import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { platformMediaPublicationContext, withPlatformMediaPublication } from '@/lib/admin/platform-media-lock';
import { assertPricingCatalogWritable } from '@/lib/admin/pricing-publish-lock';
import { reservePartnerRequest } from '@/lib/partner/operating-ledger';
import { platformMediaGateRevision, withPlatformMediaPartnerReprice } from '@/lib/partner/platform-media-publication';
import { runPartnerTick } from '@/lib/scheduler/partner-earning';

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), resync: vi.fn(), recover: vi.fn(), reconcile: vi.fn() }));
vi.mock('@/lib/partner/model-pricing', () => ({ refreshPartnerPurchaseMarkups: mocks.refresh }));
vi.mock('@/lib/partner/pricing-sync', () => ({
    resyncPartnerPricing: mocks.resync,
    reconcilePartnerPricing: mocks.reconcile,
}));
vi.mock('@/lib/admin/image-price-publication', () => ({ recoverInterruptedImagePublication: mocks.recover }));

const fixtureIds: string[] = [];
const fixtureGroups: string[] = [];

async function fixture() {
    const groupKey = 'media-lock-' + randomUUID();
    fixtureGroups.push(groupKey);
    async function partner(tier: 'A' | 'B') {
        const tenant = await prisma.tenant.create({
            data: {
                slug: 'media-lock-' + randomUUID(),
                brand_name: 'Media publication fixture',
                partner_wholesale_tier: tier,
                prepaid_balance_cny: 20,
                status: 'active',
            },
        });
        fixtureIds.push(tenant.id);
        const owner = await prisma.user.create({
            data: { email: randomUUID() + '@media-lock.test', tenant_id: tenant.id, role: 'staff' },
        });
        await prisma.tenant.update({ where: { id: tenant.id }, data: { partner_owner_id: owner.id } });
        return { tenant, owner };
    }
    const affected = await partner('A');
    const unaffected = await partner('B');
    await prisma.partnerWholesaleTierGroupDefault.create({
        data: { tier: 'A', group_key: groupKey, wholesale_ratio: 0.5 },
    });
    return { groupKey, affected, unaffected };
}

const state = (tenantId: string) =>
    prisma.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { id: true, price_revision: true, partner_price_sync_pending: true, partner_reserved_cny: true },
    });

describe.skipIf(process.env.PLATFORM_MEDIA_DB_SMOKE !== 'isolated')('real PostgreSQL media publication gates', () => {
    beforeAll(async () => {
        const database = new URL(process.env.DATABASE_URL!);
        expect(['localhost', '127.0.0.1', '[::1]']).toContain(database.hostname);
        expect(database.pathname).toMatch(/^\/platform_media_lock_test\w*$/);
        expect(await prisma.tenant.count({ where: { partner_owner_id: { not: null } } })).toBe(0);
        expect(await prisma.partnerWholesaleTierModelPrice.count()).toBe(0);
        expect(await prisma.partnerWholesaleTierGroupDefault.count()).toBe(0);
        vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
    });

    beforeEach(() => {
        mocks.refresh.mockReset();
        mocks.resync.mockReset();
        mocks.recover.mockReset().mockResolvedValue(undefined);
        mocks.reconcile.mockReset().mockResolvedValue([]);
    });

    afterEach(async () => {
        for (const groupKey of fixtureGroups.splice(0)) {
            await prisma.partnerWholesaleTierGroupDefault.deleteMany({ where: { group_key: groupKey } });
        }
        for (const id of fixtureIds.splice(0)) {
            await prisma.tenant.update({ where: { id }, data: { partner_owner_id: null } });
            await prisma.user.deleteMany({ where: { tenant_id: id } });
            await prisma.tenant.delete({ where: { id } });
        }
    });

    afterAll(async () => {
        vi.unstubAllEnvs();
        await prisma.$disconnect();
    });

    it('excludes other PostgreSQL sessions while permitting the owning publication context', async () => {
        let acquired!: () => void;
        let release!: () => void;
        const acquiredPromise = new Promise<void>((resolve) => (acquired = resolve));
        const releasedPromise = new Promise<void>((resolve) => (release = resolve));
        const busy = () => new Error('busy');
        const publication = withPlatformMediaPublication(async () => {
            expect(platformMediaPublicationContext()).toBeDefined();
            await prisma.$transaction((tx) => assertPricingCatalogWritable(tx));
            await withPlatformMediaPublication(async () => {
                await prisma.$transaction((tx) => assertPricingCatalogWritable(tx));
            }, busy);
            acquired();
            await releasedPromise;
        }, busy);
        try {
            await Promise.race([publication, acquiredPromise]);
            expect(platformMediaPublicationContext()).toBeUndefined();
            await expect(prisma.$transaction((tx) => assertPricingCatalogWritable(tx))).rejects.toMatchObject({
                code: 'pricing_publish_busy',
            });
            const competing = vi.fn();
            await expect(withPlatformMediaPublication(competing, busy)).rejects.toThrow('busy');
            expect(competing).not.toHaveBeenCalled();
        } finally {
            release();
            await publication;
        }
        await prisma.$transaction((tx) => assertPricingCatalogWritable(tx));
    });

    it('holds one session lock from the first scheduler source read through native reconciliation', async () => {
        let acquired!: () => void;
        let release!: () => void;
        const acquiredPromise = new Promise<void>((resolve) => (acquired = resolve));
        const releasedPromise = new Promise<void>((resolve) => (release = resolve));
        const busy = () => new Error('busy');
        const publication = withPlatformMediaPublication(async () => {
            acquired();
            await releasedPromise;
        }, busy);
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            await Promise.race([publication, acquiredPromise]);
            await runPartnerTick();
            expect(mocks.recover).not.toHaveBeenCalled();
            expect(mocks.refresh).not.toHaveBeenCalled();
            expect(mocks.reconcile).not.toHaveBeenCalled();
        } finally {
            release();
            await publication;
            warning.mockRestore();
        }
        let reconciling!: () => void;
        let finish!: () => void;
        const reconcilingPromise = new Promise<void>((resolve) => (reconciling = resolve));
        const finishedPromise = new Promise<void>((resolve) => (finish = resolve));
        mocks.recover.mockImplementation(async () => {
            expect(platformMediaPublicationContext()).toBeDefined();
            await prisma.$transaction((tx) => assertPricingCatalogWritable(tx));
        });
        mocks.refresh.mockImplementation(async () => {
            expect(platformMediaPublicationContext()).toBeDefined();
            return new Set();
        });
        mocks.reconcile.mockImplementation(async () => {
            expect(platformMediaPublicationContext()).toBeDefined();
            reconciling();
            await finishedPromise;
            return [];
        });
        const tick = runPartnerTick();
        try {
            await Promise.race([tick, reconcilingPromise]);
            expect(mocks.refresh).toHaveBeenCalledOnce();
            expect(mocks.reconcile).toHaveBeenCalledOnce();
            const competing = vi.fn();
            await expect(withPlatformMediaPublication(competing, busy)).rejects.toThrow('busy');
            expect(competing).not.toHaveBeenCalled();
            await expect(prisma.$transaction((tx) => assertPricingCatalogWritable(tx))).rejects.toMatchObject({
                code: 'pricing_publish_busy',
            });
        } finally {
            finish();
            await tick;
        }
        await prisma.$transaction((tx) => assertPricingCatalogWritable(tx));
    });

    it('commits the tenant gate before work and releases it only after exact repricing reconciliation', async () => {
        const { groupKey, affected, unaffected } = await fixture();
        const revision = affected.tenant.price_revision + 1;
        let finished = false;
        mocks.refresh.mockImplementation(async ({ groupKeys, gatedRevisions }) => {
            expect(finished).toBe(true);
            expect(groupKeys).toEqual([groupKey]);
            expect(gatedRevisions).toEqual(new Map([[affected.tenant.id, revision]]));
            expect(await state(affected.tenant.id)).toMatchObject({
                partner_price_sync_pending: true,
                price_revision: revision,
            });
            return new Set();
        });
        mocks.resync.mockImplementation(async (id: string) => {
            expect(finished).toBe(true);
            expect(id).toBe(affected.tenant.id);
            expect(platformMediaGateRevision(id)).toBe(revision);
            const released = await prisma.tenant.updateMany({
                where: { id, price_revision: revision, partner_price_sync_pending: true },
                data: { partner_price_sync_pending: false },
            });
            expect(released.count).toBe(1);
            return true;
        });

        await expect(
            withPlatformMediaPartnerReprice([groupKey, groupKey], async () => {
                expect(platformMediaGateRevision(affected.tenant.id)).toBe(revision);
                expect(await state(affected.tenant.id)).toMatchObject({
                    partner_price_sync_pending: true,
                    price_revision: revision,
                });
                expect(await state(unaffected.tenant.id)).toMatchObject({
                    partner_price_sync_pending: false,
                    price_revision: unaffected.tenant.price_revision,
                });
                expect(mocks.refresh).not.toHaveBeenCalled();
                expect(mocks.resync).not.toHaveBeenCalled();
                await expect(
                    reservePartnerRequest({
                        tenantId: affected.tenant.id,
                        userId: affected.owner.id,
                        userLabel: affected.owner.email,
                        newapiUserId: 111,
                        newapiUsername: 'fixture',
                        newapiTokenId: 222,
                        newapiTokenName: 'fixture-token',
                        originalNewapiTokenId: 333,
                        billingGroup: groupKey,
                        ownerCall: true,
                        priceRevision: revision,
                        quote: {
                            groupKey,
                            billingGroup: groupKey,
                            model: 'fixture-model',
                            condition: '',
                            basis: 'native',
                            shared: true,
                            wholesaleRatio: 0.5,
                            retailRatio: 0.5,
                            nativeWholesaleGroupRatio: 0.5,
                            nativeRetailGroupRatio: 0.5,
                            publicGroupRatio: 1,
                            channelIds: [],
                            officialRateCny: null,
                            nativeBaseRateCny: null,
                            basePrices: [],
                        },
                        estimateCny: 0.1,
                    }),
                ).rejects.toMatchObject({ status: 402 });
                expect((await state(affected.tenant.id)).partner_reserved_cny.toNumber()).toBe(0);
                finished = true;
                return 'done';
            }),
        ).resolves.toBe('done');
        expect(mocks.refresh).toHaveBeenCalledOnce();
        expect(mocks.resync).toHaveBeenCalledOnce();
        expect(mocks.refresh.mock.invocationCallOrder[0]).toBeLessThan(mocks.resync.mock.invocationCallOrder[0]);
        expect(await state(affected.tenant.id)).toMatchObject({
            partner_price_sync_pending: false,
            price_revision: revision,
        });
        expect(platformMediaPublicationContext()).toBeUndefined();
    });

    it.each(['refresh', 'resync'] as const)('keeps the durable gate pending if %s fails', async (failure) => {
        const { groupKey, affected } = await fixture();
        const revision = affected.tenant.price_revision + 1;
        mocks.refresh.mockResolvedValue(new Set());
        mocks.resync.mockResolvedValue(true);
        mocks[failure].mockRejectedValueOnce(new Error('fixture reconciliation failed'));
        await expect(
            withPlatformMediaPartnerReprice([groupKey], async () => {
                expect(platformMediaGateRevision(affected.tenant.id)).toBe(revision);
            }),
        ).rejects.toThrow('fixture reconciliation failed');
        expect(await state(affected.tenant.id)).toMatchObject({
            partner_price_sync_pending: true,
            price_revision: revision,
        });
        if (failure === 'refresh') expect(mocks.resync).not.toHaveBeenCalled();
        await prisma.$transaction((tx) => assertPricingCatalogWritable(tx));
    });
});
