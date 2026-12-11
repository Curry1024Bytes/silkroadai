import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import {
    resolvePartnerModelPrice,
    savePartnerWholesaleTemplate,
    savePartnerModelPriceChanges,
} from '@/lib/partner/model-pricing';

const mocks = vi.hoisted(() => ({ options: vi.fn(), comparison: vi.fn(), resync: vi.fn() }));
vi.mock('@/lib/newapi/client', () => ({
    getPricingPublishOptions: mocks.options,
    getLLmRoutePricingVersion: async () => 1,
}));
vi.mock('@/lib/newapi/quota-units', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/newapi/quota-units')>()),
    USD_TO_CNY_RATE: 1,
}));
vi.mock('@/lib/partner/pricing-sync', () => ({ resyncPartnerPricing: mocks.resync }));
vi.mock('@/lib/partner/admin-price-comparison', () => ({ loadPartnerAdminPriceComparison: mocks.comparison }));

const groupKey = `wholesale-lock-${randomUUID()}`;
const model = 'doubao-seedance-flash-261101';
const condition = '480p·none';
const identity = { group_key: groupKey, model, condition };
const partners: { id: string; tier: 'A' | 'B' }[] = [];
let groupId: string | undefined;
let modelId: string | undefined;
let createdPlatform = false;

async function makePartner(tier: 'A' | 'B') {
    const tenant = await prisma.tenant.create({
        data: {
            slug: `wholesale-lock-${randomUUID()}`,
            brand_name: 'Wholesale lock test',
            partner_wholesale_tier: tier,
        },
    });
    partners.push({ id: tenant.id, tier });
    const owner = await prisma.user.create({
        data: { email: `${randomUUID()}@wholesale-lock.test`, tenant_id: tenant.id, role: 'staff' },
    });
    await prisma.tenant.update({ where: { id: tenant.id }, data: { partner_owner_id: owner.id } });
    return tenant.id;
}

describe.skipIf(process.env.PARTNER_WHOLESALE_DB_SMOKE !== 'isolated')(
    'partner tier PostgreSQL template publication',
    () => {
        beforeAll(async () => {
            const database = new URL(process.env.DATABASE_URL!);
            expect(['localhost', '127.0.0.1', '[::1]']).toContain(database.hostname);
            expect(database.pathname).toMatch(/^\/wholesale_lock_test\w*$/);
            expect(await prisma.tenant.count({ where: { partner_owner_id: { not: null } } })).toBe(0);
            expect(await prisma.partnerWholesaleTierModelPrice.count()).toBe(0);
            expect(await prisma.partnerWholesaleTierGroupDefault.count()).toBe(0);
            vi.stubEnv('NEWAPI_LLMROUTE_PRICING_ENABLED', 'true');
            if (!(await prisma.tenant.findUnique({ where: { id: PLATFORM_TENANT_ID } }))) {
                await prisma.tenant.create({
                    data: { id: PLATFORM_TENANT_ID, slug: 'silkroadai', brand_name: 'Platform fixture' },
                });
                createdPlatform = true;
            }
            const group = await prisma.channelGroup.create({
                data: {
                    tenant_id: PLATFORM_TENANT_ID,
                    key: groupKey,
                    display_name: 'SD 官转测试',
                    newapi_group: groupKey,
                    newapi_channel_ids: [9001],
                },
            });
            groupId = group.id;
            const catalog = await prisma.catalogModel.create({
                data: {
                    tenant_id: PLATFORM_TENANT_ID,
                    slug: model,
                    display_name: 'SD Flash fixture',
                    vendor: 'bytedance',
                    modality: 'video',
                    upstream_map: { [groupKey]: { upstream_model: model, channel_id: 9001 } },
                },
            });
            modelId = catalog.id;
            const formula = [
                'u("resolution") == "480p" && u("video_input") == "none" ? tier("480p·none", u("tokens") * 39.1 / 1000000)',
                'u("resolution") == "480p" && u("video_input") == "video" ? tier("480p·video", u("tokens") * 23.8 / 1000000)',
                'u("resolution") == "720p" && u("video_input") == "none" ? tier("720p·none", u("tokens") * 33.12 / 1000000)',
                'tier("720p·video", u("tokens") * 20.16 / 1000000)',
            ].join(' : ');
            mocks.options.mockResolvedValue({
                GroupRatio: JSON.stringify({ [groupKey]: 1 }),
                'billing_setting.billing_mode': JSON.stringify({ [model]: 'tiered_expr' }),
                'billing_setting.billing_expr': JSON.stringify({ [model]: formula }),
            });
            mocks.comparison.mockResolvedValue({
                model_comparisons: [
                    {
                        group_key: groupKey,
                        model,
                        cells: ['480p·none', '480p·video', '720p·none', '720p·video'].map((key) => ({
                            condition: key,
                            purchase_prices: [{ key, label: '', amount: 20, unit: 'million_tokens' }],
                            platform_prices: [],
                        })),
                    },
                ],
            });
            mocks.resync.mockImplementation(async (tenantId: string) => {
                await prisma.tenant.update({ where: { id: tenantId }, data: { partner_price_sync_pending: false } });
                return true;
            });
            await makePartner('A');
            await makePartner('A');
            await makePartner('B');
        });

        afterAll(async () => {
            vi.unstubAllEnvs();
            if (groupId) {
                await prisma.partnerWholesaleTierModelPrice.deleteMany({ where: { group_key: groupKey } });
                await prisma.partnerWholesaleTierGroupDefault.deleteMany({ where: { group_key: groupKey } });
            }
            for (const { id } of partners) {
                await prisma.tenant.update({ where: { id }, data: { partner_owner_id: null } });
                await prisma.user.deleteMany({ where: { tenant_id: id } });
                await prisma.tenant.delete({ where: { id } });
            }
            if (modelId) await prisma.catalogModel.delete({ where: { id: modelId } });
            if (groupId) await prisma.channelGroup.delete({ where: { id: groupId } });
            if (createdPlatform) await prisma.tenant.delete({ where: { id: PLATFORM_TENANT_ID } });
            await prisma.$disconnect();
        });

        it('serializes a real tier lock, saves a direct video price and markup, and isolates tier B', async () => {
            const a = partners.filter(({ tier }) => tier === 'A');
            const b = partners.find(({ tier }) => tier === 'B')!;
            let releaseLock!: () => void;
            let acquired!: () => void;
            const released = new Promise<void>((resolve) => {
                releaseLock = resolve;
            });
            const locked = new Promise<void>((resolve) => {
                acquired = resolve;
            });
            // A second real connection holds the lock while the service tries to save.
            const holder = prisma.$transaction(async (tx) => {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('partner-wholesale-tier:A'))`;
                acquired();
                await released;
            });
            await Promise.race([locked, holder]);
            const save = savePartnerWholesaleTemplate(
                'A',
                [{ ...identity, price_cny_per_million_tokens: 30 }],
                [],
                [{ group_key: groupKey, markup_percent: 10 }],
            );
            // Attach rejection handling immediately so the lock is always released.
            const outcome = save.then(
                () => ({ error: null }),
                (error: unknown) => ({ error }),
            );
            try {
                let waiting = false;
                for (let attempt = 0; attempt < 100; attempt++) {
                    const [row] = await prisma.$queryRaw<{ waiting: boolean }[]>`
                        SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted) AS waiting
                    `;
                    if (row.waiting) {
                        waiting = true;
                        break;
                    }
                    await new Promise((resolve) => setTimeout(resolve, 20));
                }
                expect(waiting).toBe(true);
                expect(await prisma.partnerWholesaleTierModelPrice.count({ where: identity })).toBe(0);
                expect(mocks.resync).not.toHaveBeenCalled();
            } finally {
                releaseLock();
                await holder;
            }
            const result = await outcome;
            if (result.error) throw result.error;
            const saved = await prisma.partnerWholesaleTierModelPrice.findUniqueOrThrow({
                where: { tier_group_key_model_condition: { tier: 'A', ...identity } },
            });
            expect(saved.wholesale_fixed_cny?.toNumber()).toBe(30);
            expect(saved.wholesale_fixed_unit).toBe('million_tokens');
            expect(saved.wholesale_ratio).toBeNull();
            const defaults = await prisma.partnerWholesaleTierGroupDefault.findUniqueOrThrow({
                where: { tier_group_key: { tier: 'A', group_key: groupKey } },
            });
            expect(defaults.purchase_markup_percent?.toNumber()).toBe(10);
            expect(mocks.resync.mock.calls.map(([id]) => id).sort()).toEqual(a.map(({ id }) => id).sort());
            for (const partner of a) {
                const quote = await resolvePartnerModelPrice({
                    tenantId: partner.id,
                    groupKey,
                    model,
                    resolution: '480p',
                    hasVideo: false,
                    forOwner: true,
                });
                expect(quote!.officialRateCny! * quote!.wholesaleRatio).toBeCloseTo(30, 7);
                expect(await prisma.tenant.findUniqueOrThrow({ where: { id: partner.id } })).toMatchObject({
                    price_revision: 1,
                    partner_price_sync_pending: false,
                });
            }
            expect(
                await resolvePartnerModelPrice({
                    tenantId: b.id,
                    groupKey,
                    model,
                    resolution: '480p',
                    hasVideo: false,
                    forOwner: true,
                }),
            ).toBeNull();
            expect(await prisma.tenant.findUniqueOrThrow({ where: { id: b.id } })).toMatchObject({
                price_revision: 0,
                partner_price_sync_pending: false,
            });
            mocks.resync.mockClear();
            await savePartnerWholesaleTemplate('A', [], [], [{ group_key: groupKey, markup_percent: 15 }]);
            expect(mocks.resync.mock.calls.map(([id]) => id).sort()).toEqual(a.map(({ id }) => id).sort());
            expect(
                (
                    await prisma.partnerWholesaleTierGroupDefault.findUniqueOrThrow({
                        where: { tier_group_key: { tier: 'A', group_key: groupKey } },
                    })
                ).purchase_markup_percent?.toNumber(),
            ).toBe(15);
            for (const partner of a) {
                const fixed = await resolvePartnerModelPrice({
                    tenantId: partner.id,
                    groupKey,
                    model,
                    resolution: '480p',
                    hasVideo: false,
                    forOwner: true,
                });
                const markedUp = await resolvePartnerModelPrice({
                    tenantId: partner.id,
                    groupKey,
                    model,
                    resolution: '720p',
                    hasVideo: false,
                    forOwner: true,
                });
                expect(fixed!.officialRateCny! * fixed!.wholesaleRatio).toBeCloseTo(30, 7);
                expect(markedUp!.officialRateCny! * markedUp!.wholesaleRatio).toBeCloseTo(23, 3);
                expect(await prisma.tenant.findUniqueOrThrow({ where: { id: partner.id } })).toMatchObject({
                    price_revision: 2,
                    partner_price_sync_pending: false,
                });
            }
            expect(await prisma.tenant.findUniqueOrThrow({ where: { id: b.id } })).toMatchObject({
                price_revision: 0,
                partner_price_sync_pending: false,
            });
            await savePartnerWholesaleTemplate('A', [{ ...identity, ratio: null }]);
            expect(await prisma.partnerWholesaleTierModelPrice.count({ where: { tier: 'A', ...identity } })).toBe(0);
            const inherited = await resolvePartnerModelPrice({
                tenantId: a[0].id,
                groupKey,
                model,
                resolution: '480p',
                hasVideo: false,
                forOwner: true,
            });
            expect(inherited!.officialRateCny! * inherited!.wholesaleRatio).toBeCloseTo(23, 3);
            const retail = (tenantId: string, hasVideo = false) =>
                resolvePartnerModelPrice({ tenantId, groupKey, model, resolution: '480p', hasVideo });
            await savePartnerModelPriceChanges(
                a[0].id,
                {
                    retail: [
                        { ...identity, condition: '', price_cny_per_million_tokens: 35 },
                        { ...identity, price_cny_per_million_tokens: 30 },
                    ],
                },
                {},
                [],
                [{ group_key: groupKey, markup_percent: 20 }],
            );
            const storedRetail = await prisma.partnerModelPrice.findUniqueOrThrow({
                where: { tenant_id_group_key_model_condition: { tenant_id: a[0].id, ...identity } },
            });
            expect(storedRetail.retail_ratio).toBeNull();
            expect(storedRetail.retail_fixed_cny?.toNumber()).toBe(30);
            expect(storedRetail.retail_fixed_unit).toBe('million_tokens');
            const quoteSpecific = await retail(a[0].id);
            const quoteWhole = await retail(a[0].id, true);
            expect(quoteSpecific!.retailRatio * quoteSpecific!.officialRateCny!).toBeCloseTo(30, 7);
            expect(quoteWhole!.retailRatio * quoteWhole!.officialRateCny!).toBeCloseTo(35, 7);
            expect(await retail(a[1].id)).toBeNull();
            await expect(
                savePartnerModelPriceChanges(a[0].id, { retail: [{ ...identity, price_cny_per_million_tokens: 20 }] }),
            ).rejects.toThrow('售价低于批发价');
            // These writes use the real migrated CHECK constraint, preserving legacy fields and
            // allowing explicit overrides to be removed when no remaining tenant price is present.
            await savePartnerModelPriceChanges(a[0].id, {
                retail: [
                    { ...identity, ratio: null },
                    { ...identity, condition: '', ratio: null },
                ],
            });
            expect(await prisma.partnerModelPrice.count({ where: { tenant_id: a[0].id, group_key: groupKey } })).toBe(
                0,
            );
            const retailInherited = await retail(a[0].id);
            expect(retailInherited!.retailRatio * retailInherited!.officialRateCny!).toBeCloseTo(27.6, 3);
        });
    },
);
