import 'server-only';

import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { encode } from 'gpt-tokenizer';
import { withCustomerProvisioningMutex } from '@/lib/auth/customer-provisioning-queue';
import { hasCustomerPricingOriginTask } from '@/lib/customer-pricing/request-guard';
import { resolveCustomerPricingTokenIdentity } from '@/lib/customer-pricing/identity';
import { prisma } from '@/lib/db';
import { loadPartnerMachineCatalog } from '@/lib/models/machine-catalog';
import {
    createTokenForCustomer,
    getOption,
    getTokenForCustomer,
    getTokenKey,
    getUser,
    listTokensForCustomer,
    NewApiTokenSchema,
} from '@/lib/newapi/client';
import { formatTokenForDisplay } from '@/lib/newapi/token-format';
import { forwardHeaders, passthroughResponse } from '@/lib/proxy/forward';
import { estimateTokens } from '@/lib/seedance/cn-billing';
import { PartnerPricingError } from './errors';
import { isPartnerTenant, partnerOwnerUserGroup, partnerUserGroup } from './group';
import { resolvePartnerModelPrice, type PartnerModelPriceQuote } from './model-pricing';
import { ensurePartnerNativeRoute, PARTNER_SEEDANCE_TASK_PATH } from './native-route';
import { resolvePartnerOwnerRelayIdentity } from './owner-identity';
import { recordPartnerUpstreamResponse, reservePartnerRequest } from './operating-ledger';
import { reconcilePartnerRequest } from './reconcile';
import { partnerSeedancePlan } from './seedance-plan';
import { listCustomerTierGroups } from './tiers';

const BASE = process.env.NEWAPI_BASE_URL || 'http://localhost:3000';
const cache = new WeakMap<NextRequest, ReturnType<typeof identifyPartner>>();

function relayKey(req: NextRequest) {
    const path = req.nextUrl.pathname;
    const protocol = req.headers
        .get('sec-websocket-protocol')
        ?.split(',')
        .map((value) => value.trim())
        .find((value) => value.startsWith('openai-insecure-api-key.'));
    let header = protocol?.slice('openai-insecure-api-key.'.length) || req.headers.get('authorization') || '';
    if (path.includes('/v1/messages') || path.includes('/v1/models')) header = req.headers.get('x-api-key') || header;
    if (
        path === '/v1/models' ||
        path.startsWith('/v1/models/') ||
        path.startsWith('/v1beta/models') ||
        path.startsWith('/v1beta/openai/models')
    ) {
        header =
            req.headers.get('x-goog-api-key') ||
            req.nextUrl.searchParams.get('key') ||
            (path.startsWith('/v1beta/') ? req.headers.get('x-api-key') : null) ||
            header;
    }
    header = header.replace(/^Bearer\s+/i, '').trim();
    if (!header || header === 'midjourney-proxy')
        header = (req.headers.get('mj-api-secret') ?? '').replace(/^Bearer\s+/i, '').trim();
    const [key, suffix] = header.replace(/^sk-/, '').split('-');
    return key && !/\s/.test(key) ? { key, suffix } : null;
}

async function identifyPartner(req: NextRequest) {
    const key = relayKey(req);
    if (!key) return null;
    const identity = await resolveCustomerPricingTokenIdentity(key.key);
    if (!identity) return null;
    const user = await prisma.user.findUnique({
        where: { id: identity.userId },
        select: {
            id: true,
            email: true,
            status: true,
            tenant_id: true,
            newapi_user_id: true,
            newapi_access_token: true,
            tenant: {
                select: {
                    id: true,
                    status: true,
                    partner_owner_id: true,
                    prepaid_balance_cny: true,
                    partner_reserved_cny: true,
                    price_revision: true,
                    partner_price_sync_pending: true,
                },
            },
        },
    });
    if (!user || !isPartnerTenant(user.tenant_id)) return null;
    return { identity, key, user };
}

export function partnerForRequest(req: NextRequest) {
    let pending = cache.get(req);
    if (!pending) {
        pending = identifyPartner(req);
        cache.set(req, pending);
    }
    return pending;
}

type Partner = NonNullable<Awaited<ReturnType<typeof identifyPartner>>>;

function record(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseBody(body: BodyInit | null | undefined): Record<string, unknown> {
    if (body instanceof FormData) return Object.fromEntries(body);
    if (typeof body === 'string') {
        try {
            return record(JSON.parse(body));
        } catch {
            /* new-api never receives an unpriced model */
        }
    }
    return {};
}

async function verifyOriginalToken(req: NextRequest, partner: Partner, readOnly = false) {
    const { key, user, identity } = partner;
    const tenant = user.tenant;
    if (!tenant || tenant.status !== 'active' || user.status !== 'active')
        throw new PartnerPricingError('代理站或账号不可用。', 403);
    if (key.suffix !== undefined || req.headers.has('sec-websocket-protocol'))
        throw new PartnerPricingError('代理调用暂不支持指定渠道或 WebSocket。', 400);
    if (!identity.tokenId || !user.newapi_user_id || !user.newapi_access_token)
        throw new PartnerPricingError('未能验证 API Key。', 401);
    const personalAuth = { userId: user.newapi_user_id, accessToken: user.newapi_access_token };
    const token = NewApiTokenSchema.parse(await getTokenForCustomer(personalAuth, identity.tokenId));
    if (
        token.id !== identity.tokenId ||
        token.user_id !== personalAuth.userId ||
        token.status !== 1 ||
        (token.expired_time >= 0 && token.expired_time <= Date.now() / 1000)
    )
        throw new PartnerPricingError('API Key 已停用或过期。', 401);
    // There is no native API to deduct a separate finite token budget atomically.
    if (!readOnly && !token.unlimited_quota)
        throw new PartnerPricingError('代理调用需要关闭 API Key 的单独额度限制。', 403);
    if (token.allow_ips?.trim()) {
        const headers = forwardHeaders(req);
        headers.set('authorization', `Bearer sk-${key.key}`);
        for (const name of ['x-api-key', 'x-goog-api-key', 'mj-api-secret', 'sec-websocket-protocol'])
            headers.delete(name);
        const verified = await fetch(`${BASE}/v1/models`, { headers, cache: 'no-store', redirect: 'error' });
        await verified.body?.cancel();
        if (!verified.ok) throw new PartnerPricingError('API Key 未通过访问校验。', 403);
    }
    const allowed = token.model_limits_enabled
        ? new Set(token.model_limits.split(',').map((model) => model.trim()))
        : undefined;
    const owner = tenant.partner_owner_id === user.id;
    return { tenant, personalAuth, allowed, owner, token };
}

async function verifyOriginal(req: NextRequest, partner: Partner, forCatalog = false) {
    const original = await verifyOriginalToken(req, partner, forCatalog);
    const { tenant, token } = original;
    const { identity, user } = partner;
    const groups = await listCustomerTierGroups(tenant.id, user.id);
    const tier =
        groups.find((group) => group.key === identity.tierKey) ??
        (identity.source === 'legacy_system' ? groups.find((group) => group.newapi_group === token.group) : undefined);
    if (!tier || token.group !== tier.newapi_group)
        throw new PartnerPricingError('此 API Key 的分组未开放或尚未同步。', 403);
    return { ...original, tier };
}

const tokenCache = new Map<string, { tokenId: number; name: string; key: string; validUntil: number }>();

async function getRelayToken(auth: { userId: number; accessToken: string }, group: string, model: string) {
    const fingerprint = createHash('sha256')
        .update(JSON.stringify([group, model]))
        .digest('hex')
        .slice(0, 20);
    const name = `portal-internal-partner-${fingerprint}`;
    const key = `${auth.userId}:${fingerprint}`;
    const hit = tokenCache.get(key);
    if (hit && hit.validUntil > Date.now()) return hit;
    return withCustomerProvisioningMutex(`partner-relay:${key}`, async () => {
        const hit = tokenCache.get(key);
        if (hit && hit.validUntil > Date.now()) return hit;
        const find = async () => {
            for (let page = 1; page <= 25; page++) {
                const { items, total } = await listTokensForCustomer(auth, page, 100);
                const token = items.find((item) => item.name === name);
                if (token) return NewApiTokenSchema.parse(token);
                if (page * 100 >= total) return undefined;
            }
            throw new PartnerPricingError('代理内部 Key 列表超出核对上限。', 503);
        };
        let token = await find();
        if (!token) {
            await createTokenForCustomer(auth, {
                name,
                group,
                expired_time: -1,
                unlimited_quota: true,
                model_limits_enabled: true,
                model_limits: model,
            });
            token = await find();
        }
        if (
            !token ||
            token.group !== group ||
            !token.model_limits_enabled ||
            token.model_limits !== model ||
            token.user_id !== auth.userId ||
            token.status !== 1 ||
            !token.unlimited_quota ||
            token.expired_time !== -1 ||
            token.cross_group_retry ||
            token.auto_groups?.length
        )
            throw new PartnerPricingError('代理内部 Key 未通过核对。', 503);
        const result = {
            tokenId: token.id,
            name,
            key: formatTokenForDisplay(await getTokenKey(auth, token.id)),
            validUntil: Date.now() + 30_000,
        };
        if (tokenCache.size >= 1000) tokenCache.clear();
        tokenCache.set(key, result);
        return result;
    });
}

const VIDEO_SUBMIT = /^\/(v1\/(videos(?:\/generations)?|video\/generations)|api\/v3\/contents\/generations\/tasks)\/?$/;
const VIDEO_QUERY =
    /^\/(v1\/(videos(?:\/generations)?|video\/generations|tasks)|api\/v3\/contents\/generations\/tasks)\/(task_[A-Za-z0-9_-]+)(?:\/content|\/artifacts(?:\/[^/]+)?)?\/?$/;
const RELAY_POST =
    /^\/(v1\/(chat\/completions|messages|responses|completions|embeddings|images\/(generations|edits)|audio\/(speech|transcriptions|translations)|moderations)|v1beta\/(?:openai\/)?models\/[^/]+:[\w]+)\/?$/;
const ARK_TASK_PATH = '/api/v3/contents/generations/tasks';

function estimatedCny(
    quote: PartnerModelPriceQuote,
    body: Record<string, unknown>,
    plan: ReturnType<typeof partnerSeedancePlan>,
) {
    if (quote.basis === 'official_video_token') {
        if (!plan || quote.officialRateCny === null) throw new PartnerPricingError('无法核对视频计费条件。', 400);
        return (
            (estimateTokens(plan.resolution, plan.seconds) / 1e6) *
            quote.officialRateCny *
            quote.wholesaleRatio *
            (plan.hasVideo ? 1.5 : 1)
        );
    }
    const fixed = quote.basePrices.filter((price) => price.unit === 'call');
    if (fixed.length)
        return Math.max(...fixed.map((price) => price.amount)) * (Number(body.n) || 1) * quote.wholesaleRatio;
    const tokenRate = Math.max(0, ...quote.basePrices.map((price) => price.amount));
    if (tokenRate <= 0) throw new PartnerPricingError('无法核对模型计费单位。', 503);
    const output = Number(
        body.max_completion_tokens ??
            body.max_output_tokens ??
            body.max_tokens ??
            record(body.generationConfig).maxOutputTokens ??
            4096,
    );
    const input = encode(JSON.stringify(body), { disallowedSpecial: new Set() }).length;
    return ((input + Math.max(0, output)) * tokenRate * quote.wholesaleRatio) / 1e6;
}

function relayHeaders(init: RequestInit, key: string) {
    const headers = new Headers(init.headers);
    for (const name of [
        'x-api-key',
        'x-goog-api-key',
        'mj-api-secret',
        'sec-websocket-protocol',
        'cookie',
        'proxy-authorization',
    ])
        headers.delete(name);
    headers.set('authorization', `Bearer ${key}`);
    return headers;
}

export function partnerRelayError(error: unknown) {
    if (!(error instanceof PartnerPricingError))
        console.warn('[partner-relay] request blocked', { name: (error as Error)?.name });
    const code = error instanceof PartnerPricingError ? error.status : 503;
    return NextResponse.json(
        {
            error: {
                code: code === 402 ? 'partner_insufficient_balance' : 'partner_relay_unavailable',
                type: code >= 500 ? 'server_error' : 'invalid_request_error',
                message: error instanceof PartnerPricingError ? error.message : '暂时无法核验代理调用，请稍后重试。',
            },
        },
        { status: code },
    );
}

export async function partnerRelayFetch(
    req: NextRequest,
    url: string,
    init: RequestInit & { duplex?: 'half' },
): Promise<Response> {
    const partner = await partnerForRequest(req);
    if (!partner) return fetch(url, init);
    const target = new URL(url);
    if (target.origin !== new URL(BASE).origin) throw new Error('Invalid partner relay origin');
    const path = target.pathname;
    const method = init.method ?? req.method;
    const taskMatch = method === 'GET' ? VIDEO_QUERY.exec(path) : null;
    if (taskMatch) {
        const task = await prisma.partnerRequest.findFirst({
            where: { user_id: partner.user.id, tenant_id: partner.user.tenant_id!, task_id: taskMatch[3] },
        });
        if (!task) return fetch(url, init);
        const original = await verifyOriginalToken(req, partner, true);
        const auth = task.owner_call
            ? await resolvePartnerOwnerRelayIdentity(original.tenant.id, partner.user.id)
            : original.personalAuth;
        if (
            !auth ||
            auth.userId !== task.newapi_user_id ||
            (partner.identity.tierKey && partner.identity.tierKey !== task.group_key) ||
            (original.allowed && !original.allowed.has(task.model))
        )
            throw new PartnerPricingError('任务不可用。', 404);
        const token = await getRelayToken(auth, task.billing_group, task.model);
        if (path.startsWith(`${ARK_TASK_PATH}/`) && task.condition)
            target.pathname = `${PARTNER_SEEDANCE_TASK_PATH}/${taskMatch[3]}`;
        target.searchParams.delete('key');
        return fetch(target.href, { ...init, headers: relayHeaders(init, token.key), redirect: 'error' });
    }
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
        if (path.startsWith('/v1beta/')) throw new PartnerPricingError('请使用 /v1/models 查询代理可售模型。', 404);
        return fetch(url, init);
    }
    const submittedTask = VIDEO_SUBMIT.test(path);
    if (method !== 'POST' || (!submittedTask && !RELAY_POST.test(path)))
        throw new PartnerPricingError('代理计费暂不支持此 API。', 400);
    const body = parseBody(init.body);
    const model = path.startsWith('/v1beta/') ? /\/models\/([^/:]+):/.exec(path)?.[1] : body.model;
    if (typeof model !== 'string' || !model || hasCustomerPricingOriginTask(body))
        throw new PartnerPricingError('请指定可售模型并提交独立任务。', 400);

    const original = await verifyOriginal(req, partner);
    const { tenant, tier, personalAuth, allowed, owner } = original;
    if (tenant.partner_price_sync_pending) throw new PartnerPricingError('代理模型价格正在同步。', 503);
    if (tenant.prepaid_balance_cny.lte(tenant.partner_reserved_cny))
        throw new PartnerPricingError('代理运营余额不足。', 402);
    if (allowed && !allowed.has(model)) throw new PartnerPricingError('此 API Key 无权调用该模型。', 403);
    const plan = submittedTask ? partnerSeedancePlan(model, body, path.startsWith('/api/v3/')) : null;
    const quote = await resolvePartnerModelPrice({
        tenantId: tenant.id,
        groupKey: tier.key,
        model,
        resolution: plan?.resolution,
        hasVideo: plan?.hasVideo,
        forOwner: owner,
    });
    if (!quote) throw new PartnerPricingError('当前分组未开放此模型或价格条件。', 404);
    if (quote.basis === 'official_video_token' && !submittedTask)
        throw new PartnerPricingError('请使用视频生成接口。', 400);
    const auth = owner ? await resolvePartnerOwnerRelayIdentity(tenant.id, partner.user.id) : personalAuth;
    if (!auth) throw new PartnerPricingError('代理调用身份不可用。', 503);
    const [remote, consumeLogging] = await Promise.all([getUser(auth.userId), getOption('LogConsumeEnabled', true)]);
    const expectedGroup = owner ? partnerOwnerUserGroup(tenant.id) : partnerUserGroup(tenant.id);
    if (
        remote.id !== auth.userId ||
        remote.status !== 1 ||
        remote.role !== 1 ||
        remote.group !== expectedGroup ||
        consumeLogging !== 'true'
    )
        throw new PartnerPricingError('代理账号或消费日志配置尚未验证。', 503);
    if (remote.quota <= 0) throw new PartnerPricingError('客户充值余额不足。', 402);
    const { billingGroup } = await ensurePartnerNativeRoute({
        tenantId: tenant.id,
        quote,
        newapiUserId: auth.userId,
        newapiUserGroup: remote.group,
        forOwner: owner,
    });
    const token = await getRelayToken(auth, billingGroup, model);
    const estimateCny = estimatedCny(quote, body, plan);
    if (!Number.isFinite(estimateCny) || estimateCny < 0)
        throw new PartnerPricingError('请求的计费预估超出允许范围。', 400);
    const id = await reservePartnerRequest({
        tenantId: tenant.id,
        userId: partner.user.id,
        userLabel: partner.user.email,
        ownerCall: owner,
        newapiUserId: auth.userId,
        newapiUsername: remote.username,
        newapiTokenId: token.tokenId,
        newapiTokenName: token.name,
        billingGroup,
        quote,
        estimateCny,
        priceRevision: tenant.price_revision,
    });
    if (path.replace(/\/$/, '') === ARK_TASK_PATH && quote.basis === 'official_video_token')
        target.pathname = PARTNER_SEEDANCE_TASK_PATH;
    target.searchParams.delete('key');
    const response = await fetch(target.href, { ...init, headers: relayHeaders(init, token.key), redirect: 'error' });
    await recordPartnerUpstreamResponse(id, response, submittedTask);
    void reconcilePartnerRequest(id).catch(() => {
        /* Durable scheduler retries. */
    });
    return response;
}

export async function partnerModelResponse(req: NextRequest, id?: string): Promise<NextResponse | null> {
    const partner = await partnerForRequest(req);
    if (!partner) return null;
    const { tenant, tier, allowed, owner } = await verifyOriginal(req, partner, true);
    const list = await loadPartnerMachineCatalog({
        tenantId: tenant.id,
        tierKey: tier.key,
        allowedModels: allowed,
        forOwner: owner,
    });
    if (!id) return NextResponse.json(list);
    const model = list.data?.find((entry) => entry.id === id);
    return model ? NextResponse.json(model) : partnerRelayError(new PartnerPricingError('模型不可用。', 404));
}

export function forwardPartnerRelayError(response: Response) {
    return passthroughResponse(response);
}
