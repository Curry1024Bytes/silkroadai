import 'server-only';

import { z } from 'zod';
import {
    getSaleRuleOptions,
    listChannelsForCatalogSync,
    listGroupUserRatios,
    type NewApiChannel,
} from '@/lib/newapi/client';
import {
    llmroutePricingEnabled,
    parseLLmRoutePricingRules,
    llmrouteScopeRatio,
    type LLmRoutePricingRules,
} from '@/lib/newapi/llmroute-pricing';
import { parseLiveSaleOptions } from '@/lib/pricing-rules/options';
import { AIGAS_AUDIO_MODEL, AIGAS_AUDIO_PLUGIN_KEY, AIGAS_TASK_PLUGIN_KEY } from '@/lib/newapi/catalog-sync-advanced';
import { SD_SPECIAL_GROUP, sdSpecialPublicModelForSku } from '@/lib/sd-special-video';
import { PartnerPricingError } from './errors';
import { partnerOwnerUserGroup, partnerUserGroup } from './group';
import type { PartnerModelPriceQuote } from './model-pricing';

export const PARTNER_BILLING_GROUP = /^pp-[a-z0-9-]{1,61}$/;
/**
 * 公共分组计费时，代理自用身份在 new-api 的分组倍率恒为 1：它只是余额闸门，
 * 真实采购成本由 Portal 账本按每个模型的自用倍率记录（quota × ownerRatio）。
 */
export const PARTNER_OWNER_SHARED_GROUP_RATIO = 1;
export const PARTNER_SEEDANCE_TASK_PATH = '/llmroute-partner-seedance/contents/generations/tasks';
export const PARTNER_AIGAS_TASK_PLUGIN_KEY = 'llmroute_partner_aigas';
const PARTNER_SEEDANCE_PLUGIN = 'llmroute_partner_seedance';
const SEEDANCE_PLUGIN = 'llmroute_seedance';

const provisionedRoutesSchema = z.array(
    z
        .object({
            groupKey: z.string().min(1),
            model: z.string().min(1),
            condition: z.string(),
            billingGroup: z.string().regex(PARTNER_BILLING_GROUP),
            channelIds: z.array(z.number().int().positive()).min(1),
        })
        .strict(),
);
type PartnerNativeRoute = z.infer<typeof provisionedRoutesSchema>[number];

function unavailable(): never {
    throw new PartnerPricingError('当前模型的代理计费渠道尚未配置，或配置核对失败。', 503);
}

function csv(value: unknown): string[] {
    return typeof value === 'string'
        ? value
              .split(',')
              .map((part) => part.trim())
              .filter(Boolean)
        : [];
}

function channelObject(value: unknown): Record<string, unknown> | undefined {
    try {
        const parsed: unknown = typeof value === 'string' ? JSON.parse(value || '{}') : (value ?? {});
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
        return undefined;
    }
}

function usesTaskPlugin(channel: NewApiChannel, key: string) {
    // The production fork and the isolated official build assign different channel type IDs.
    const setting = channelObject(channel.setting);
    return (channel.type === 61 || channel.type === 65) && setting?.task_plugin_key === key;
}

function videoProvider(channel: NewApiChannel, model: string) {
    const mapping = channelObject(channel.model_mapping);
    if (!mapping || typeof channel.base_url !== 'string') return null;
    const name = Object.hasOwn(mapping, model) ? mapping[model] : model;
    if (typeof name !== 'string' || !name.trim()) return null;
    const base = channel.base_url.trim().replace(/\/+$/, '');
    return base ? JSON.stringify([base, name]) : null;
}

export function partnerRouteKey(groupKey: string, model: string, condition: string): string {
    return JSON.stringify([groupKey, model, condition]);
}

export function loadProvisionedPartnerRoutes() {
    try {
        const routes = provisionedRoutesSchema.parse(JSON.parse(process.env.PARTNER_NATIVE_BILLING_ROUTES ?? '[]'));
        const byKey = new Map(
            routes.map((route) => [partnerRouteKey(route.groupKey, route.model, route.condition), route]),
        );
        if (
            byKey.size !== routes.length ||
            new Set(routes.map((route) => route.billingGroup)).size !== routes.length ||
            routes.some((route) => new Set(route.channelIds).size !== route.channelIds.length)
        )
            unavailable();
        return byKey;
    } catch {
        unavailable();
    }
}

export function partnerNativeRouteMatches(args: {
    route: PartnerNativeRoute;
    sourceGroup: string;
    sourceChannelIds: number[];
    channels: NewApiChannel[];
    groupRatio: Record<string, number>;
    usableGroups: Record<string, string>;
}): boolean {
    const { route, sourceGroup, sourceChannelIds, channels, groupRatio, usableGroups } = args;
    const { billingGroup, channelIds, model } = route;
    if (billingGroup === sourceGroup || !(groupRatio[billingGroup] > 0) || Object.hasOwn(usableGroups, billingGroup))
        return false;
    const matches = channels.filter(
        (channel) =>
            channel.status === 1 && csv(channel.group).includes(billingGroup) && csv(channel.models).includes(model),
    );
    if (matches.length !== channelIds.length || matches.some((channel) => !channelIds.includes(channel.id)))
        return false;
    const sources = channels.filter(
        (channel) =>
            channel.status === 1 &&
            sourceChannelIds.includes(channel.id) &&
            csv(channel.group).includes(sourceGroup) &&
            csv(channel.models).includes(model),
    );
    if (sourceGroup === SD_SPECIAL_GROUP && sdSpecialPublicModelForSku(model)) {
        if (route.condition) return false;
        const providers = new Set(
            sources
                .filter((channel) => usesTaskPlugin(channel, AIGAS_TASK_PLUGIN_KEY))
                .map((channel) => videoProvider(channel, model)),
        );
        providers.delete(null);
        return matches.every(
            (channel) =>
                !sourceChannelIds.includes(channel.id) &&
                csv(channel.group).every(
                    (group) => PARTNER_BILLING_GROUP.test(group) && !Object.hasOwn(usableGroups, group),
                ) &&
                usesTaskPlugin(channel, PARTNER_AIGAS_TASK_PLUGIN_KEY) &&
                providers.has(videoProvider(channel, model)),
        );
    }
    if (!route.condition) return sources.length > 0;

    const providers = new Set(
        sources
            .filter((channel) => usesTaskPlugin(channel, SEEDANCE_PLUGIN))
            .map((channel) => videoProvider(channel, model)),
    );
    providers.delete(null);
    return matches.every((channel) => {
        const models = csv(channel.models);
        return (
            !sourceChannelIds.includes(channel.id) &&
            models.length === 1 &&
            csv(channel.group).every(
                (group) => PARTNER_BILLING_GROUP.test(group) && !Object.hasOwn(usableGroups, group),
            ) &&
            usesTaskPlugin(channel, PARTNER_SEEDANCE_PLUGIN) &&
            providers.has(videoProvider(channel, model))
        );
    });
}

export function partnerGroupPermitted(
    permission: Record<string, string>,
    usableGroups: Record<string, string>,
    group: string,
): boolean {
    if (Object.hasOwn(permission, `-:${group}`)) return false;
    return (
        Object.hasOwn(permission, `+:${group}`) ||
        Object.hasOwn(permission, group) ||
        Object.hasOwn(usableGroups, group)
    );
}

/**
 * 公共分组计费：代理直接以客户原分组（档次 newapi_group）为计费分组，
 * 于是客户侧倍率走 GroupGroupRatio[partner-X][分组]，自用侧恒为 1（只是余额闸门）。
 * 这里只校验分组本身对代理身份可见、倍率 > 0，且该分组里有可用渠道在供这个模型，
 * 渠道必须就是目录记录的渠道集合。
 */
export function partnerSharedGroupMatches(args: {
    group: string;
    model: string;
    channelIds: number[];
    channels: NewApiChannel[];
    groupRatio: Record<string, number>;
}): boolean {
    const { group, model, channelIds, channels, groupRatio } = args;
    if (!group || !(groupRatio[group] > 0) || !channelIds.length) return false;
    const serving = channels
        .filter(
            (channel) =>
                channel.status === 1 && csv(channel.group).includes(group) && csv(channel.models).includes(model),
        )
        .map((channel) => channel.id);
    // 至少有一个该档次的启用渠道在公开分组里供这个模型，否则 new-api 会 503，价格也核不上。
    return serving.some((id) => channelIds.includes(id));
}

/** Model-specific policy reuses the published group and admits only catalog-confirmed serving channels. */
export function partnerPolicyRouteMatches(args: {
    group: string;
    model: string;
    condition: string;
    channelIds: number[];
    channels: NewApiChannel[];
    groupRatio: Record<string, number>;
}): boolean {
    const { group, model, condition, channelIds, channels, groupRatio } = args;
    if (!group || !(groupRatio[group] > 0) || !channelIds.length) return false;
    const serving = channels.filter(
        (channel) => channel.status === 1 && csv(channel.group).includes(group) && csv(channel.models).includes(model),
    );
    const plugin =
        model === AIGAS_AUDIO_MODEL
            ? AIGAS_AUDIO_PLUGIN_KEY
            : group === SD_SPECIAL_GROUP && sdSpecialPublicModelForSku(model)
              ? AIGAS_TASK_PLUGIN_KEY
              : /^wan3\.0-(?:480p|720p|1080p)(?:-prime)?-官方版$/.test(model)
                ? 'aigas-wan'
                : condition && !/^[124]k$/.test(condition)
                  ? SEEDANCE_PLUGIN
                  : undefined;
    return (
        serving.length > 0 &&
        serving.every((channel) => channelIds.includes(channel.id) && (!plugin || usesTaskPlugin(channel, plugin)))
    );
}

export function partnerPolicyRatioMatches(
    rules: LLmRoutePricingRules,
    userGroup: string,
    billingGroup: string,
    model: string,
    condition: string,
    ratio: number,
): boolean {
    const scope = rules.groups[userGroup];
    return scope?.managed === true && llmrouteScopeRatio(scope, billingGroup, model, condition) === ratio;
}

/** Verify a preprovisioned, immutable billing target before sending a customer request. */
export async function ensurePartnerNativeRoute(args: {
    tenantId: string;
    quote: PartnerModelPriceQuote;
    newapiUserId: number;
    newapiUserGroup: string;
    forOwner: boolean;
}): Promise<{ billingGroup: string }> {
    const { tenantId, quote, newapiUserId, newapiUserGroup, forOwner } = args;
    if (newapiUserGroup !== (forOwner ? partnerOwnerUserGroup(tenantId) : partnerUserGroup(tenantId))) unavailable();
    if (quote.policy) {
        if (!(await llmroutePricingEnabled())) unavailable();
        const { billingGroup } = quote;
        const [rawOptions, channels] = await Promise.all([getSaleRuleOptions(), listChannelsForCatalogSync()]);
        const live = parseLiveSaleOptions(rawOptions);
        const rules = parseLLmRoutePricingRules(rawOptions);
        const permission = live.specialUsable[newapiUserGroup] ?? {};
        if (
            live.diagnostics.length ||
            Object.hasOwn(rules.users, String(newapiUserId)) ||
            !partnerGroupPermitted(permission, live.usableGroups, billingGroup) ||
            !partnerPolicyRatioMatches(
                rules,
                newapiUserGroup,
                billingGroup,
                quote.model,
                quote.condition,
                quote.nativeRetailGroupRatio,
            ) ||
            !partnerPolicyRouteMatches({
                group: billingGroup,
                model: quote.model,
                condition: quote.condition,
                channelIds: quote.channelIds,
                channels,
                groupRatio: live.groupRatio,
            })
        )
            unavailable();
        // A task may deliver a different resolution; the complete allowed-condition snapshot must match.
        const modelRule = rules.groups[newapiUserGroup]?.tiers[billingGroup]?.models?.[quote.model];
        if (quote.conditionRates) {
            const rates = Object.entries(quote.conditionRates);
            if (
                !modelRule?.conditions ||
                modelRule.ratio !== undefined ||
                Object.keys(modelRule.conditions).length !== rates.length ||
                rates.some(([condition, price]) => modelRule.conditions?.[condition] !== price.nativeRetailGroupRatio)
            )
                unavailable();
        } else if (modelRule?.conditions || modelRule?.ratio !== quote.nativeRetailGroupRatio) {
            unavailable();
        }
        return { billingGroup };
    }
    if (quote.shared) {
        const { billingGroup } = quote;
        const [rawOptions, channels, perUser] = await Promise.all([
            getSaleRuleOptions(),
            listChannelsForCatalogSync(),
            listGroupUserRatios(billingGroup),
        ]);
        const live = parseLiveSaleOptions(rawOptions);
        const permission = live.specialUsable[newapiUserGroup] ?? {};
        if (
            live.diagnostics.length ||
            (forOwner
                ? quote.nativeRetailGroupRatio !== PARTNER_OWNER_SHARED_GROUP_RATIO
                : !(quote.nativeRetailGroupRatio > 0)) ||
            !partnerGroupPermitted(permission, live.usableGroups, billingGroup) ||
            perUser.some((entry) => entry.user_id === newapiUserId) ||
            live.groupGroupRatio[newapiUserGroup]?.[billingGroup] !==
                (forOwner ? PARTNER_OWNER_SHARED_GROUP_RATIO : quote.nativeRetailGroupRatio) ||
            !partnerSharedGroupMatches({
                group: billingGroup,
                model: quote.model,
                channelIds: quote.channelIds,
                channels,
                groupRatio: live.groupRatio,
            })
        )
            unavailable();
        return { billingGroup };
    }
    const route = loadProvisionedPartnerRoutes().get(partnerRouteKey(quote.groupKey, quote.model, quote.condition));
    if (!route || route.billingGroup === quote.billingGroup) unavailable();
    const { billingGroup } = route;

    const [rawOptions, channels, perUser] = await Promise.all([
        getSaleRuleOptions(),
        listChannelsForCatalogSync(),
        listGroupUserRatios(billingGroup),
    ]);
    const live = parseLiveSaleOptions(rawOptions);
    const permission = live.specialUsable[newapiUserGroup] ?? {};
    if (
        live.diagnostics.length ||
        Object.hasOwn(permission, `-:${billingGroup}`) ||
        !(Object.hasOwn(permission, `+:${billingGroup}`) || Object.hasOwn(permission, billingGroup)) ||
        perUser.some((entry) => entry.user_id === newapiUserId) ||
        live.groupGroupRatio[newapiUserGroup]?.[billingGroup] !==
            (forOwner ? quote.nativeWholesaleGroupRatio : quote.nativeRetailGroupRatio) ||
        !partnerNativeRouteMatches({
            route,
            sourceGroup: quote.billingGroup,
            sourceChannelIds: quote.channelIds,
            channels,
            groupRatio: live.groupRatio,
            usableGroups: live.usableGroups,
        })
    )
        unavailable();
    return { billingGroup };
}
