import 'server-only';
import { Prisma, type DisplayPriceEdition } from '@prisma/client';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID as tenant_id } from '@/lib/admin/tenant-scope';
import { loadBrowserCatalog } from '@/lib/models/catalog-browser';
import { candidate, editionContent, type Command, type Content, type Edition, type Overview } from './schema';
import { origin, reviewRows } from './review';
import { fetchCandidates } from './sources';

const DAY = 86400000;
const catalog = () =>
    loadBrowserCatalog(undefined, { includePriceBreakdown: true, useNewApiGroupNames: true, forPriceReview: true });
const feed = () => prisma.displayPriceFeed.upsert({ where: { tenant_id }, create: { tenant_id }, update: {} });
export class ReviewError extends Error {}
function check(valid: unknown, message = '数据已更新，请重新加载后核对。'): asserts valid {
    if (!valid) throw new ReviewError(message);
}
function edition(row: Pick<DisplayPriceEdition, 'revision' | 'active' | 'content' | 'action' | 'created_at'>): Edition {
    return {
        revision: row.revision,
        active: row.active,
        content: editionContent.parse(row.content),
        action: row.action,
        createdAt: row.created_at.toISOString(),
    };
}
// Select the newest revision BEFORE looking at active. A withdrawal must never uncover an older price.
async function latest(slugs: string[]) {
    if (!slugs.length) return new Map<string, Edition>();
    const rows = await prisma.$queryRaw<
        Pick<DisplayPriceEdition, 'slug' | 'revision' | 'active' | 'content' | 'action' | 'created_at'>[]
    >`
        SELECT DISTINCT ON (slug) slug, revision, active, content, action, created_at
        FROM display_price_editions WHERE tenant_id=${tenant_id}::uuid AND slug IN (${Prisma.join(slugs)})
        ORDER BY slug, revision DESC`;
    return new Map(rows.map((row) => [row.slug, edition(row)]));
}
export async function publicEditions(slugs: string[]) {
    const [editions, settings] = await Promise.all([
        latest(slugs),
        prisma.displayPriceFeed.findUnique({ where: { tenant_id }, select: { usd_cny: true } }),
    ]);
    return {
        usdCny: settings?.usd_cny?.toNumber() ?? null,
        editions: new Map([...editions].flatMap(([slug, v]) => (v.active ? [[slug, v.content] as const] : []))),
    };
}
export async function history(slug: string) {
    return (
        await prisma.displayPriceEdition.findMany({ where: { tenant_id, slug }, orderBy: { revision: 'desc' } })
    ).map(edition);
}
export async function overview(): Promise<Overview> {
    const [state, models] = await Promise.all([feed(), catalog()]);
    const publications = await latest(models.models.map((m) => m.slug));
    const fresh = !!state.fetched_at && !state.error && Date.now() - state.fetched_at.getTime() < 2 * DAY;
    return {
        version: state.version,
        automatic: state.automatic,
        autoPublish: state.auto_publish,
        usdCny: state.usd_cny?.toNumber() ?? null,
        checkedAt: state.checked_at?.toISOString() ?? null,
        fetchedAt: state.fetched_at?.toISOString() ?? null,
        error: state.error,
        rows: reviewRows(models, candidate.array().parse(state.snapshot), publications, fresh),
    };
}
async function write(
    version: number,
    data: Prisma.DisplayPriceFeedUpdateManyMutationInput,
    editions: Prisma.DisplayPriceEditionCreateManyInput[] = [],
) {
    await prisma.$transaction(async (tx) => {
        const updated = await tx.displayPriceFeed.updateMany({
            where: { tenant_id, version },
            data: { ...data, version: { increment: 1 } },
        });
        check(updated.count === 1);
        if (editions.length) await tx.displayPriceEdition.createMany({ data: editions });
    });
}
export async function refresh(version?: number, actor = 'system:display-prices') {
    const state = await feed();
    if (version === undefined) {
        if (
            !state.automatic ||
            (state.checked_at && Date.now() - state.checked_at.getTime() < (state.error ? 3600000 : DAY))
        )
            return;
    } else check(state.version === version);
    let models: Awaited<ReturnType<typeof catalog>>;
    let snapshot: Awaited<ReturnType<typeof fetchCandidates>>;
    try {
        models = await catalog();
        if (!models.models.length) throw Error();
        snapshot = await fetchCandidates(models.models.map((m) => m.slug));
        if (!snapshot.length && Array.isArray(state.snapshot) && state.snapshot.length) throw Error();
    } catch {
        await write(state.version, {
            checked_at: new Date(),
            error: '同步失败，已保留上次成功的数据。请检查两处数据源后重试。',
        });
        return { published: 0, failed: true };
    }
    const now = new Date();
    const editions: Prisma.DisplayPriceEditionCreateManyInput[] = [];
    if (state.auto_publish && snapshot.length) {
        const publications = await latest(snapshot.map((c) => c.slug));
        for (const row of reviewRows(models, snapshot, publications, true)) {
            const keys = Object.keys(row.autoRates);
            if (!keys.length) continue;
            editions.push({
                tenant_id,
                slug: row.slug,
                revision: 1,
                active: true,
                actor,
                action: row.batch ? 'auto' : 'auto-partial',
                content: editionContent.parse({
                    currency: 'USD',
                    rates: row.autoRates,
                    sources: Object.fromEntries(keys.map((key) => [key, 'both'])),
                    // Metadata comes from models.dev alone and is not part of the two-source agreement.
                    metadata: {},
                    reviewedAt: now.toISOString(),
                    fetchedAt: now.toISOString(),
                }),
            });
        }
    }
    await write(state.version, { snapshot, fetched_at: now, checked_at: now, error: null }, editions);
    return { published: editions.length, failed: false };
}
export async function execute(cmd: Command, actor: string) {
    if (cmd.action === 'refresh') return refresh(cmd.version, actor);
    if (cmd.action === 'settings')
        return write(cmd.version, {
            usd_cny: cmd.usdCny,
            automatic: cmd.automatic,
            ...(cmd.autoPublish !== undefined && { auto_publish: cmd.autoPublish }),
        });
    const { version, fetchedAt, rows } = await overview();
    check(version === cmd.version);
    const slugs = cmd.action === 'batch' ? cmd.slugs : [cmd.slug];
    check(new Set(slugs).size === slugs.length);
    const editions: Prisma.DisplayPriceEditionCreateManyInput[] = [];
    for (const slug of slugs) {
        const row = rows.find((r) => r.slug === slug);
        check(row, '模型不在当前在售目录中。');
        const { current, candidate } = row;
        let content: Content;
        if (cmd.action === 'withdraw') {
            check(current?.active);
            content = current.content;
        } else {
            check(!row.existing, '已有独立维护的官方基准，请在原入口管理。');
            if (cmd.action === 'restore') {
                const target = await prisma.displayPriceEdition.findUnique({
                    where: { tenant_id_slug_revision: { tenant_id, slug, revision: cmd.revision } },
                });
                check(target?.active && target.revision !== (current?.revision ?? 0), '无法恢复该版本。');
                content = edition(target).content;
            } else {
                check(cmd.action !== 'batch' || row.batch, '仅允许批量确认首次发布且两源完整一致的模型。');
                const currency = cmd.action === 'batch' ? 'USD' : cmd.currency;
                const rates = cmd.action === 'batch' ? candidate.base : cmd.rates;
                check(Object.keys(rates).length, '请至少核对一个计费项。');
                const sources = Object.fromEntries(
                    Object.entries(rates).map(([k, v]) => [k, origin(k, v, currency, candidate)]),
                );
                content = editionContent.parse({
                    currency,
                    rates,
                    sources,
                    metadata: candidate.metadata,
                    reviewedAt: new Date().toISOString(),
                    fetchedAt,
                });
            }
            const allowed = new Set(row.specs.map((c) => c.key));
            check(
                Object.keys(content.rates).every((k) => allowed.has(k)),
                '计费规格已变化，请逐项核对。',
            );
        }
        editions.push({
            tenant_id,
            slug,
            revision: (current?.revision ?? 0) + 1,
            active: cmd.action !== 'withdraw',
            content,
            actor,
            action: cmd.action === 'restore' ? `restore:${cmd.revision}` : cmd.action,
        });
    }
    await write(version, {}, editions);
}
