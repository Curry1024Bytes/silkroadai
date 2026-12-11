import 'server-only';

import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { fingerprint } from '@/lib/customer-pricing/math';
import { getModelPricingConfigs, getPricingPublishOptions, patchModelPricingConfigs } from '@/lib/newapi/client';
import { preparePartnerImagePricePublication } from '@/lib/partner/image-price-publication';
import { assertPricingCatalogWritable, PricingPublishError } from './pricing-publish-lock';
import { modelOptionState, type OptionWrite } from './pricing-simple-core';
import type { NewApiModelPricingConfig } from '@/lib/newapi/client';

const journalSchema = z
    .object({
        id: z.string().uuid(),
        startedAt: z.number().int(),
        model: z.string().min(1),
        beforeVersion: z.string().min(1),
        beforeOptions: z.string(),
        before: z.record(z.string(), z.unknown()),
        after: z.record(z.string(), z.unknown()),
        gates: z.array(
            z.object({
                tenantId: z.string().uuid(),
                revision: z.number().int(),
                platformOwned: z.boolean().optional(),
            }),
        ),
    })
    .strict();
type Journal = z.infer<typeof journalSchema>;

const unconfirmed = () =>
    new PricingPublishError('pricing_image_unconfirmed', '图片价格发布待恢复，受影响代理保持暂停。', 502);

/** Called in the preflight transaction while holding the catalog and admission locks.
 * The caller commits this intent before any model or partner price is written remotely.
 */
export async function prepareImagePublication(
    tx: Prisma.TransactionClient,
    config: NewApiModelPricingConfig,
    options: Record<string, unknown>,
    writes: OptionWrite[],
) {
    const after = { ...config.pricing };
    for (const write of writes) {
        if (write.entry !== config.model_name) throw new Error('Unexpected image pricing edit');
        if (write.target === undefined) delete after[write.key];
        else after[write.key] = write.target;
    }
    const journal: Journal = {
        id: randomUUID(),
        startedAt: Date.now(),
        model: config.model_name,
        beforeVersion: config.version,
        beforeOptions: modelOptionState(options, config.model_name),
        before: config.pricing,
        after,
        gates: await preparePartnerImagePricePublication(tx, config.model_name),
    };
    await tx.pricingPublishCoordinator.update({
        where: { id: 'newapi' },
        data: { active_job_id: journal.id, image_publication: journal as Prisma.InputJsonValue },
    });
    return journal;
}

/** Clear only inside the same transaction as the verified local catalog changes.
 * Committing this row distinguishes a successful COMMIT from an interrupted one.
 */
export async function completeImagePublication(tx: Prisma.TransactionClient, id: string) {
    const updated = await tx.pricingPublishCoordinator.updateMany({
        where: { id: 'newapi', active_job_id: id },
        data: { active_job_id: null, image_publication: Prisma.DbNull },
    });
    if (updated.count !== 1) throw unconfirmed();
}

/** Restore the last committed contract with an atomic per-model version check.
 * Recovery only clears pending markers owned by this operation's revisions.
 */
export async function recoverImagePublication(id: string) {
    return prisma.$transaction(
        async (tx) => {
            await assertPricingCatalogWritable(tx, { imagePublicationJobId: id });
            const row = await tx.pricingPublishCoordinator.findUnique({ where: { id: 'newapi' } });
            const journal = journalSchema.safeParse(row?.image_publication);
            if (!journal.success || journal.data.id !== id) throw unconfirmed();
            const record = journal.data;
            try {
                const [live] = await getModelPricingConfigs([record.model]);
                if (fingerprint(live.pricing) !== fingerprint(record.before)) {
                    if (fingerprint(live.pricing) !== fingerprint(record.after)) throw unconfirmed();
                    await patchModelPricingConfigs([
                        { model_name: record.model, expected_version: live.version, pricing: record.before },
                    ]);
                }
                const [restored] = await getModelPricingConfigs([record.model]);
                if (
                    fingerprint(restored.pricing) !== fingerprint(record.before) ||
                    modelOptionState(await getPricingPublishOptions(), record.model) !== record.beforeOptions
                )
                    throw unconfirmed();
            } catch {
                throw unconfirmed();
            }
            for (const gate of record.gates) {
                const updated = await tx.tenant.updateMany({
                    where: { id: gate.tenantId, price_revision: gate.revision, partner_price_sync_pending: true },
                    data: gate.platformOwned
                        ? { partner_price_sync_pending: true }
                        : { partner_price_sync_pending: false, price_revision: { increment: 1 } },
                });
                if (updated.count !== 1) throw unconfirmed();
            }
            await completeImagePublication(tx, id);
        },
        { timeout: 120_000, maxWait: 5_000 },
    );
}

/** Run during the existing partner scheduler. Wait longer than the publisher
 * transaction timeout so normal preparation/main-transaction handoff can finish.
 */
export async function recoverInterruptedImagePublication() {
    const row = await prisma.pricingPublishCoordinator.findUnique({
        where: { id: 'newapi' },
        select: { active_job_id: true, image_publication: true },
    });
    if (!row?.active_job_id || !row.image_publication) return;
    const journal = journalSchema.safeParse(row.image_publication);
    if (!journal.success || journal.data.id !== row.active_job_id) throw unconfirmed();
    if (Date.now() - journal.data.startedAt < 180_000) return;
    await recoverImagePublication(row.active_job_id);
}
