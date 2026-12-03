import { assertPricingCatalogWritable, PricingPublishError } from '@/lib/admin/pricing-publish-lock';
import { resolveAdmin } from '@/lib/admin/auth';
import {
    readMarketplaceDescriptions,
    readPricingDescriptions,
    supplierModelName,
} from '@/lib/admin/model-descriptions';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { unauthorizedResponse } from '@/lib/admin-auth';
import { prisma } from '@/lib/db';
import { getChannelStrict } from '@/lib/newapi/client';
import { SD_SPECIAL_GROUP, sdSpecialPublicModelForSku } from '@/lib/sd-special-video';
import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';

const AIGAS_PRICING_URL = 'https://www.aigasapi.com/api/pricing';
const OFFICIAL_SUPPLIER_ORIGIN = 'https://token.xinhankr.com';

async function fetchMetadata(url: URL): Promise<unknown> {
    try {
        const response = await fetch(url, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(6_000),
            cache: 'no-store',
            redirect: 'error',
        });
        return response.ok ? await response.json() : null;
    } catch {
        return null;
    }
}

function groupMapping(group: { key: string; newapi_channel_ids: number[] } | undefined, upstreamMap: unknown) {
    if (!group || !upstreamMap || typeof upstreamMap !== 'object' || Array.isArray(upstreamMap)) return undefined;
    const row = (upstreamMap as Record<string, unknown>)[group.key];
    if (!row || typeof row !== 'object' || !('channel_id' in row) || !('upstream_model' in row)) return undefined;
    if (
        typeof row.channel_id === 'number' &&
        group.newapi_channel_ids.includes(row.channel_id) &&
        typeof row.upstream_model === 'string'
    ) {
        return { channelId: row.channel_id, model: row.upstream_model };
    }
}

export async function POST(request: NextRequest) {
    const admin = await resolveAdmin(request, 'superadmin');
    if (!admin) return unauthorizedResponse(request);

    const groups = await prisma.channelGroup.findMany({
        where: {
            tenant_id: PLATFORM_TENANT_ID,
            enabled: true,
            newapi_group: { in: [SD_SPECIAL_GROUP, 'SD官转'] },
        },
        select: { key: true, newapi_group: true, newapi_channel_ids: true },
    });
    const specialGroup = groups.find((group) => group.newapi_group === SD_SPECIAL_GROUP);
    const officialGroup = groups.find((group) => group.newapi_group === 'SD官转');
    const newApiBase = process.env.NEWAPI_BASE_URL || 'http://localhost:3000';
    const [newApiResponse, aigasResponse, marketplaceResponse, officialChannels] = await Promise.all([
        fetchMetadata(new URL('/api/pricing', newApiBase)),
        specialGroup ? fetchMetadata(new URL(AIGAS_PRICING_URL)) : null,
        officialGroup ? fetchMetadata(new URL('/api/v1/marketplace/public', OFFICIAL_SUPPLIER_ORIGIN)) : null,
        Promise.all(
            (officialGroup?.newapi_channel_ids ?? []).map(async (id) => getChannelStrict(id).catch(() => null)),
        ),
    ]);

    const newApi = readPricingDescriptions(newApiResponse);
    const aigas = readPricingDescriptions(aigasResponse);
    const marketplace = readMarketplaceDescriptions(marketplaceResponse);
    const channels = new Map(officialChannels.flatMap((channel) => (channel ? [[channel.id, channel] as const] : [])));
    const unavailable = [
        ...(!newApi ? ['new-api'] : []),
        ...(specialGroup && !aigas ? [SD_SPECIAL_GROUP] : []),
        ...(officialGroup && (!marketplace || officialChannels.some((channel) => !channel)) ? ['SD官转'] : []),
    ];
    if (!newApi && !aigas && !(marketplace && channels.size)) {
        return NextResponse.json({ error: 'upstream_unavailable', unavailable }, { status: 502 });
    }

    try {
        const updated = await prisma.$transaction(async (tx) => {
            await assertPricingCatalogWritable(tx);
            const models = await tx.catalogModel.findMany({
                where: { tenant_id: PLATFORM_TENANT_ID, archived: false },
                select: { id: true, slug: true, upstream_map: true, upstream_description: true },
            });
            let count = 0;
            let specialMatched = 0;
            let officialMatched = 0;
            for (const model of models) {
                const special = groupMapping(specialGroup, model.upstream_map);
                const official = groupMapping(officialGroup, model.upstream_map);
                let nextDescription: string | null | undefined;
                if (special && sdSpecialPublicModelForSku(special.model)) {
                    nextDescription = aigas?.get(special.model);
                    if (nextDescription != null) specialMatched++;
                } else if (official) {
                    const channel = channels.get(official.channelId);
                    if (
                        channel &&
                        typeof channel.base_url === 'string' &&
                        channel.base_url.replace(/\/+$/, '') === OFFICIAL_SUPPLIER_ORIGIN
                    ) {
                        const supplierModel = supplierModelName(channel, official.model);
                        if (supplierModel) nextDescription = marketplace?.get(supplierModel);
                    }
                    if (nextDescription != null) officialMatched++;
                } else {
                    nextDescription = newApi?.get(model.slug);
                }
                if (nextDescription === undefined || nextDescription === model.upstream_description) continue;
                await tx.catalogModel.update({
                    where: { id: model.id },
                    data: { upstream_description: nextDescription },
                });
                count++;
            }
            return { count, specialMatched, officialMatched };
        });
        return NextResponse.json({ success: true, ...updated, unavailable });
    } catch (error) {
        if (error instanceof PricingPublishError)
            return NextResponse.json({ error: error.code, message: error.message }, { status: error.status });
        if (error && typeof error === 'object' && 'code' in error && ['P2028', 'P2034'].includes(String(error.code)))
            return NextResponse.json(
                { error: 'catalog_write_busy', message: '目录正在被修改或等待价格发布，请稍后重试。' },
                { status: 409 },
            );
        throw error;
    }
}
