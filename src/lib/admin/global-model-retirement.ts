import 'server-only';

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { assertPricingCatalogWritable, PricingPublishError } from '@/lib/admin/pricing-publish-lock';
import { prisma } from '@/lib/db';
import {
    getChannelStrict,
    listChannelsForCatalogSync,
    updateChannelStrict,
    type NewApiChannel,
} from '@/lib/newapi/client';
import {
    buildGlobalModelRetirementPlan,
    GlobalModelRetirementPlanError,
    type GlobalModelRetirementPlan,
    type GlobalRetirementChannelChange,
    type RetirementCatalogModel,
    type RetirementChannel,
} from './global-model-retirement-plan';

export class GlobalModelRetirementError extends Error {
    constructor(
        public code: string,
        message: string,
        public status = 409,
        public appliedChannelIds: number[] = [],
        public blockers: GlobalModelRetirementPlan['blockers'] = [],
    ) {
        super(message);
        this.name = 'GlobalModelRetirementError';
    }
}

type Db = Pick<Prisma.TransactionClient, 'catalogModel'>;

interface RetirementSource {
    target: RetirementCatalogModel;
    catalog: RetirementCatalogModel[];
    channels: NewApiChannel[];
}

interface RetirementPreview {
    preview_token: string;
    model: { id: string; slug: string; display_name: string };
    target_names: string[];
    channels: Array<
        Pick<GlobalRetirementChannelChange, 'id' | 'name' | 'status' | 'removed_models' | 'removed_mapping_keys'>
    >;
    blockers: GlobalModelRetirementPlan['blockers'];
    price_history: 'preserved';
}

const modelSelect = {
    id: true,
    slug: true,
    display_name: true,
    enabled: true,
    archived: true,
    updated_at: true,
    upstream_map: true,
    pending_upstream_map: true,
} satisfies Prisma.CatalogModelSelect;

function canonical(value: unknown): string {
    if (value instanceof Date) return JSON.stringify(value.toISOString());
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object')
        return `{${Object.entries(value as Record<string, unknown>)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
            .join(',')}}`;
    return JSON.stringify(value) ?? 'null';
}

function signingSecret(): string {
    const secret = process.env.PORTAL_JWT_SECRET;
    if (!secret)
        throw new GlobalModelRetirementError('retirement_unavailable', '全局下架签名配置不可用，请检查服务配置。', 503);
    return secret;
}

function relevantChannel(channel: RetirementChannel) {
    return {
        id: channel.id,
        name: channel.name ?? null,
        status: channel.status ?? null,
        models: channel.models,
        model_mapping: channel.model_mapping,
    };
}

function snapshot(source: RetirementSource, plan: GlobalModelRetirementPlan) {
    return {
        target: source.target,
        catalog: source.catalog,
        channels: source.channels.map(relevantChannel).sort((a, b) => a.id - b.id),
        plan,
    };
}

function issueToken(source: RetirementSource, plan: GlobalModelRetirementPlan, timestamp: number): string {
    const payload = canonical({
        purpose: 'portal-global-model-retirement-v1',
        tenantId: PLATFORM_TENANT_ID,
        timestamp,
        snapshot: snapshot(source, plan),
    });
    return `${timestamp}.${createHmac('sha256', signingSecret()).update(payload).digest('hex')}`;
}

function verifyToken(token: string, source: RetirementSource, plan: GlobalModelRetirementPlan): void {
    const match = /^(\d{13})\.([a-f0-9]{64})$/.exec(token);
    const timestamp = Number(match?.[1]);
    if (
        !match ||
        !Number.isSafeInteger(timestamp) ||
        Date.now() - timestamp > 10 * 60_000 ||
        timestamp > Date.now() + 30_000
    )
        throw new GlobalModelRetirementError('preview_stale', '全局下架预览已过期，请重新预览。');
    const expected = issueToken(source, plan, timestamp).split('.')[1];
    const actualBytes = Buffer.from(match[2], 'hex');
    const expectedBytes = Buffer.from(expected, 'hex');
    if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes))
        throw new GlobalModelRetirementError('preview_stale', '模型目录或 new-api 渠道已变化，请重新预览后确认。');
}

async function readSource(db: Db, modelId: string): Promise<RetirementSource> {
    const [target, catalog, listing] = await Promise.all([
        db.catalogModel.findFirst({ where: { id: modelId, tenant_id: PLATFORM_TENANT_ID }, select: modelSelect }),
        db.catalogModel.findMany({
            where: { tenant_id: PLATFORM_TENANT_ID },
            orderBy: { id: 'asc' },
            select: modelSelect,
        }),
        listChannelsForCatalogSync(),
    ]);
    if (!target) throw new GlobalModelRetirementError('model_not_found', '平台模型不存在。', 404);
    if (!Array.isArray(listing) || listing.some((channel) => !Number.isSafeInteger(channel.id) || channel.id <= 0))
        throw new GlobalModelRetirementError('channels_unavailable', 'new-api 渠道列表不完整，未执行任何修改。', 502);

    const ids = [...new Set(listing.map(({ id }) => id))].sort((a, b) => a - b);
    if (ids.length !== listing.length)
        throw new GlobalModelRetirementError(
            'channels_unavailable',
            'new-api 渠道列表存在重复记录，未执行任何修改。',
            502,
        );

    const channels: NewApiChannel[] = [];
    for (let index = 0; index < ids.length; index += 8) {
        const batch = await Promise.all(
            ids.slice(index, index + 8).map(async (id) => {
                try {
                    return await getChannelStrict(id);
                } catch {
                    throw new GlobalModelRetirementError(
                        'channels_unavailable',
                        `读取 new-api 渠道 #${id} 失败，未执行任何修改。`,
                        502,
                    );
                }
            }),
        );
        channels.push(...batch);
    }

    return {
        target: target as RetirementCatalogModel,
        catalog: catalog as RetirementCatalogModel[],
        channels,
    };
}

function buildPlan(source: RetirementSource): GlobalModelRetirementPlan {
    try {
        return buildGlobalModelRetirementPlan({
            target: source.target,
            catalog: source.catalog,
            channels: source.channels as RetirementChannel[],
        });
    } catch (error) {
        if (error instanceof GlobalModelRetirementPlanError)
            throw new GlobalModelRetirementError('retirement_blocked', error.message);
        throw error;
    }
}

function publicPreview(source: RetirementSource, plan: GlobalModelRetirementPlan): RetirementPreview {
    const timestamp = Date.now();
    return {
        preview_token: issueToken(source, plan, timestamp),
        model: { id: source.target.id, slug: source.target.slug, display_name: source.target.display_name },
        target_names: plan.target_names,
        channels: plan.channels.map(({ id, name, status, removed_models, removed_mapping_keys }) => ({
            id,
            name,
            status,
            removed_models,
            removed_mapping_keys,
        })),
        blockers: plan.blockers,
        price_history: 'preserved',
    };
}

export async function previewGlobalModelRetirement(modelId: string): Promise<RetirementPreview> {
    const source = await readSource(prisma, modelId);
    const plan = buildPlan(source);
    return publicPreview(source, plan);
}

function channelMatchesSnapshot(current: NewApiChannel, expected: NewApiChannel): boolean {
    return canonical(relevantChannel(current)) === canonical(relevantChannel(expected));
}

function modelsValue(_format: 'string' | 'array', models: string[]): string {
    // new-api's Channel.Models is a Go string, so always use its wire format
    // even if the planner accepted an array-shaped source for compatibility.
    return models.join(',');
}

function mappingValue(_format: 'string' | 'object', mapping: Record<string, string>): string {
    // new-api's Channel.ModelMapping is *string. A null read is valid and is
    // parsed by the planner as an empty object, but sending `{}` back is an
    // invalid JSON type and the API rejects the channel update with HTTP 200.
    return JSON.stringify(mapping);
}

function channelStateMatches(channel: NewApiChannel, change: GlobalRetirementChannelChange): boolean {
    try {
        const models =
            typeof channel.models === 'string'
                ? channel.models === ''
                    ? []
                    : channel.models.split(',').map((name) => name.trim())
                : Array.isArray(channel.models) &&
                    channel.models.every((name) => typeof name === 'string' && name.trim())
                  ? channel.models.map((name) => String(name).trim())
                  : null;
        const mappingRaw = channel.model_mapping;
        const mapping = typeof mappingRaw === 'string' ? (mappingRaw.trim() ? JSON.parse(mappingRaw) : {}) : mappingRaw;
        return (
            Array.isArray(models) &&
            canonical(models) === canonical(change.after_models) &&
            mapping !== null &&
            typeof mapping === 'object' &&
            !Array.isArray(mapping) &&
            canonical(mapping) === canonical(change.after_mapping)
        );
    } catch {
        return false;
    }
}

export async function applyGlobalModelRetirement(modelId: string, previewToken: string) {
    const appliedChannelIds: number[] = [];
    try {
        return await prisma.$transaction(
            async (tx) => {
                await assertPricingCatalogWritable(tx);
                const source = await readSource(tx, modelId);
                const plan = buildPlan(source);
                verifyToken(previewToken, source, plan);
                if (plan.blockers.length)
                    throw new GlobalModelRetirementError(
                        'shared_route',
                        '该模型与其他 Portal 模型共用渠道路由。请先处理预览列出的冲突模型；本次没有修改渠道。',
                        409,
                        [],
                        plan.blockers,
                    );

                for (const change of plan.channels) {
                    await tx.$queryRaw`SELECT 1`;
                    let current: NewApiChannel;
                    try {
                        current = await getChannelStrict(change.id);
                    } catch {
                        throw new GlobalModelRetirementError(
                            'channel_read_failed',
                            `读取渠道 #${change.id} 失败；已更新渠道：${appliedChannelIds.join(', ') || '无'}。请重新预览后继续。`,
                            502,
                            [...appliedChannelIds],
                        );
                    }
                    const expected = source.channels.find((channel) => channel.id === change.id);
                    if (!expected || !channelMatchesSnapshot(current, expected))
                        throw new GlobalModelRetirementError(
                            'preview_stale',
                            `渠道 #${change.id} 在确认期间发生变化；已更新渠道：${appliedChannelIds.join(', ') || '无'}。请重新预览后继续。`,
                            409,
                            [...appliedChannelIds],
                        );

                    const next: NewApiChannel = {
                        ...current,
                        models: modelsValue(change.models_format, change.after_models),
                        model_mapping: mappingValue(change.mapping_format, change.after_mapping),
                    };
                    await updateChannelStrict(next).catch(() => {});

                    let confirmed: NewApiChannel | null = null;
                    try {
                        confirmed = await getChannelStrict(change.id);
                    } catch {
                        // The write may have committed despite a lost response. Leave its state
                        // for a fresh preview instead of guessing or replaying the old object.
                    }
                    if (!confirmed || !channelStateMatches(confirmed, change))
                        throw new GlobalModelRetirementError(
                            'channel_write_unverified',
                            `渠道 #${change.id} 的移除结果无法核实；已核实更新渠道：${appliedChannelIds.join(', ') || '无'}。请重新预览后继续，不要手动重放旧配置。`,
                            502,
                            [...appliedChannelIds],
                        );
                    appliedChannelIds.push(change.id);
                }

                await tx.catalogModel.update({
                    where: {
                        id: source.target.id,
                        tenant_id: PLATFORM_TENANT_ID,
                        updated_at: source.target.updated_at,
                    },
                    data: {
                        enabled: false,
                        archived: true,
                        upstream_map: {} as Prisma.InputJsonValue,
                        pending_upstream_map: {} as Prisma.InputJsonValue,
                    },
                });

                return {
                    success: true as const,
                    model: { id: source.target.id, slug: source.target.slug },
                    updated_channel_ids: [...appliedChannelIds],
                    removed_channels: plan.channels.length,
                    price_history: 'preserved' as const,
                };
            },
            { maxWait: 15_000, timeout: 120_000, isolationLevel: 'Serializable' },
        );
    } catch (error) {
        if (error instanceof GlobalModelRetirementError) {
            if (error.appliedChannelIds.length === 0 && appliedChannelIds.length > 0)
                error.appliedChannelIds = [...appliedChannelIds];
            throw error;
        }
        if (error instanceof PricingPublishError) throw error;
        if (
            error &&
            typeof error === 'object' &&
            'code' in error &&
            ['P2025', 'P2028', 'P2034'].includes(String(error.code))
        )
            throw new GlobalModelRetirementError(
                'preview_stale',
                `Portal 配置正在被修改；已更新渠道：${appliedChannelIds.join(', ') || '无'}。请重新预览后继续。`,
                409,
                [...appliedChannelIds],
            );
        throw new GlobalModelRetirementError(
            'retirement_failed',
            `全局下架未能完整完成；已核实更新渠道：${appliedChannelIds.join(', ') || '无'}。请重新预览并核对状态。`,
            502,
            [...appliedChannelIds],
        );
    }
}
