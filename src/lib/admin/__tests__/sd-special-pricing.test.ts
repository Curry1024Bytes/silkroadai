import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminPrincipal } from '../auth';

const mock = vi.hoisted(() => {
    const db = {
        channelGroup: { findMany: vi.fn() },
        catalogModel: { findMany: vi.fn(), create: vi.fn() },
        platformMediaPricingRule: { findFirst: vi.fn(async () => null) },
        platformMediaPricingGroupRule: { findFirst: vi.fn(async () => null) },
        catalogPrice: { create: vi.fn() },
        adminAuditLog: { create: vi.fn() },
    };
    return {
        db,
        transaction: vi.fn((run: (tx: typeof db) => unknown) => run(db)),
        lock: vi.fn(),
        readCost: vi.fn(),
        saveCost: vi.fn(),
        readRetail: vi.fn(),
        saveRetail: vi.fn(),
    };
});

vi.mock('@/lib/db', () => ({ prisma: { ...mock.db, $transaction: mock.transaction } }));
vi.mock('../pricing-publish-lock', async (original) => ({
    ...(await original<typeof import('../pricing-publish-lock')>()),
    assertPricingCatalogWritable: mock.lock,
}));
vi.mock('../sd-special-cost', () => ({ readSdSpecialCosts: mock.readCost, saveSdSpecialCost: mock.saveCost }));
vi.mock('../sd-special-retail', () => ({ loadSdSpecialRetail: mock.readRetail, saveSdSpecialRetail: mock.saveRetail }));

import { loadSdSpecialPrices, saveSdSpecialPrices } from '../sd-special-pricing';

const sku = 'sd-2.5-1080P-novideo';
const admin: AdminPrincipal = { user: null, viaBreakGlass: true, role: 'superadmin', tenant_id: null };
const request = { ip: null, userAgent: null };
const edit = { sku, version: 'v1', costRevision: null };
const livePrice = { sku, ready: true, channel_id: 21, version: 'v1', price_cny_per_second: 1 };

beforeEach(() => {
    vi.clearAllMocks();
    mock.db.channelGroup.findMany.mockResolvedValue([{ key: 'sd', newapi_group: 'SD特惠', newapi_channel_ids: [21] }]);
    mock.db.catalogModel.findMany.mockResolvedValue([]);
    mock.db.catalogModel.create.mockResolvedValue({ id: 'model-id' });
    mock.readCost.mockResolvedValue(new Map());
    mock.saveCost.mockResolvedValue({ channelId: 21, purchase: 0.78, costRevision: 1 });
    mock.readRetail.mockResolvedValue([livePrice]);
    mock.saveRetail.mockResolvedValue([{ ...livePrice, version: 'v2', price_cny_per_second: 1.25 }]);
});

describe('SD 特惠价格录入', () => {
    it('lists the complete inventory, including specs without a configured route', async () => {
        const rows = await loadSdSpecialPrices(admin);
        expect(rows).toHaveLength(35);
        expect(new Set(rows.map((row) => row.sku)).size).toBe(35);
        expect(rows.find((row) => row.sku === sku)).toMatchObject({
            ready: true,
            retail: 1,
            catalogPending: true,
            reference: 'without',
        });
        expect(rows.find((row) => row.sku === 'sd-2-vip-4k')).toMatchObject({ ready: false, retail: null });
    });

    it('saves a procurement revision without a native pricing write', async () => {
        const result = await saveSdSpecialPrices(admin, { ...edit, purchase: 0.78 }, request);
        expect(mock.saveCost).toHaveBeenCalledWith(
            admin,
            { sku, channelId: 21, purchase: 0.78, costRevision: null },
            mock.db,
        );
        expect(mock.saveRetail).not.toHaveBeenCalled();
        expect(result).toMatchObject({ sku, purchase: 0.78, retail: 1, costRevision: 1 });
    });

    it('creates the missing catalog SKU and snapshots the confirmed native retail price', async () => {
        mock.readRetail.mockResolvedValueOnce([{ ...livePrice, price_cny_per_second: null }]);
        const result = await saveSdSpecialPrices(admin, { ...edit, retail: 1.25 }, request);
        expect(mock.db.catalogModel.create).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    slug: sku,
                    upstream_map: { sd: { channel_id: 21, upstream_model: sku } },
                }),
            }),
        );
        expect(mock.saveRetail).toHaveBeenCalledWith('SD特惠', [
            { sku, expected_version: 'v1', price_cny_per_second: 1.25 },
        ]);
        expect(mock.db.catalogPrice.create).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    model_id: 'model-id',
                    billing_details: expect.objectContaining({ unit: 'cny_per_second', default_price: 1.25 }),
                }),
            }),
        );
        expect(result).toMatchObject({ sku, purchase: null, retail: 1.25, version: 'v2', catalogPending: false });
    });

    it('repairs a missing snapshot at the already live price', async () => {
        const result = await saveSdSpecialPrices(admin, { ...edit, retail: 1 }, request);
        expect(mock.saveRetail).not.toHaveBeenCalled();
        expect(mock.db.catalogPrice.create).toHaveBeenCalledOnce();
        expect(result).toMatchObject({ retail: 1, catalogPending: false });
    });

    it('rejects stale retail versions before any pricing mutation', async () => {
        await expect(
            saveSdSpecialPrices(admin, { ...edit, retail: 1.25, version: 'old' }, request),
        ).rejects.toMatchObject({
            code: 'sd_retail_conflict',
        });
        expect(mock.saveRetail).not.toHaveBeenCalled();
        expect(mock.db.catalogPrice.create).not.toHaveBeenCalled();
    });
});
