import 'server-only';

import { NextRequest, NextResponse } from 'next/server';
import { encode } from 'gpt-tokenizer';
import { fetchWithCustomerPricingAdmission, hasCustomerPricingOriginTask } from '@/lib/customer-pricing/request-guard';
import { resolveCustomerPricingTokenIdentity } from '@/lib/customer-pricing/identity';
import { prisma } from '@/lib/db';
import { loadPartnerMachineCatalog } from '@/lib/models/machine-catalog';
import { getOption, getTokenForCustomer, getUser, NewApiTokenSchema } from '@/lib/newapi/client';
import { forwardHeaders, passthroughResponse } from '@/lib/proxy/forward';
import { estimateTokens } from '@/lib/seedance/cn-billing';
import {
    isActiveSdSpecialModel,
    resolveSdSpecialVideoRequest,
    SD_SPECIAL_GROUP,
    sdSpecialPublicModelForSku,
} from '@/lib/sd-special-video';
import { isSharedApiHost, permitsApiHost, apiOrigin } from './api-domain';
import { PartnerPricingError } from './errors';
import { isPartnerTenant, partnerOwnerUserGroup, partnerUserGroup } from './group';
import { resolvePartnerModelPrice, type PartnerModelPriceQuote } from './model-pricing';
import { ensurePartnerNativeRoute, PARTNER_BILLING_GROUP, PARTNER_SEEDANCE_TASK_PATH } from './native-route';
import { resolvePartnerOwnerRelayIdentity } from './owner-identity';
import { recordPartnerUpstreamResponse, reservePartnerRequest } from './operating-ledger';
import { reconcilePartnerRequest } from './reconcile';
import { getPartnerRelayToken } from './relay-token';
import { partnerSeedancePlan } from './seedance-plan';
import { listCustomerTierGroups } from './tiers';

const BASE = process.env.NEWAPI_BASE_URL || 'http://localhost:3000';
const responseOrigins = new WeakMap<NextRequest, string>();
export function relayResponseOrigin(req: NextRequest) {
    return responseOrigins.get(req) ?? apiOrigin();
}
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
    const host = (req.headers.get('host') ?? req.nextUrl.host).toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
    const shared = isSharedApiHost(host);
    function rejectDomain(): never {
        throw new PartnerPricingError('API Key 与调用域名不匹配，请核对控制台中的 API 地址。', 403);
    }
    const key = relayKey(req);
    if (!key) {
        if (!shared) throw new PartnerPricingError('请提供 API Key。', 401);
        return null;
    }
    const identity = await resolveCustomerPricingTokenIdentity(key.key);
    if (!identity) return shared ? null : rejectDomain();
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
                    api_domains: { where: { state: { in: ['active', 'retiring'] } } },
                    prepaid_balance_cny: true,
                    partner_reserved_cny: true,
                    price_revision: true,
                    partner_price_sync_pending: true,
                },
            },
        },
    });
    if (!user || !isPartnerTenant(user.tenant_id)) return shared ? null : rejectDomain();
    const tenant = user.tenant;
    const system = identity.source === 'system_hash' || identity.source === 'legacy_system';
    if (
        !tenant ||
        tenant.status !== 'active' ||
        user.status !== 'active' ||
        !permitsApiHost(host, tenant.api_domains ?? [], tenant.partner_owner_id === user.id, system)
    )
        rejectDomain();
    const active = tenant.api_domains?.find((row) => row.state === 'active');
    // Internal creative tools only accept the platform cache URL for a known task.
    if (active && !(system && shared)) responseOrigins.set(req, apiOrigin(active.domain));
    // Portal retains revoked keys for audit after deleting the native token.
    // Reject their known status before a native lookup can fail as unavailable.
    if (identity.source === 'customer_key' && identity.keyStatus && identity.keyStatus !== 'active')
        throw new PartnerPricingError('API Key 已停用或过期。', 401);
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

const IMAGE_INPUT_FIELDS = new Set([
    'image',
    'images',
    'image[]',
    'images[]',
    'image_url',
    'image_urls',
    'imageurl',
    'imageurls',
    'input_image',
    'input_images',
    'inputimage',
    'inputimages',
    'reference_image',
    'reference_images',
    'referenceimage',
    'referenceimages',
    'start_image',
    'end_image',
    'startimage',
    'endimage',
    'mask',
    'mask_image',
    'maskimage',
    'cached_content',
    'cachedcontent',
]);
const IMAGE_CONTENT_TYPES = new Set(['image', 'image_url', 'input_image', 'input_image_url', 'input_file']);
const GEMINI_MEDIA_FIELDS = new Set(['inline_data', 'inlinedata', 'file_data', 'filedata']);

function hasImageReference(value: unknown): boolean {
    if (typeof value === 'string') return value.trim().length > 0;
    if (Array.isArray(value)) return value.some(hasImageReference);
    if (value && typeof value === 'object') return Object.keys(value).length > 0;
    return false;
}

function hasImagePayloadInJson(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(hasImagePayloadInJson);
    if (!value || typeof value !== 'object') return false;

    const object = value as Record<string, unknown>;
    const type = typeof object.type === 'string' ? object.type.toLowerCase() : '';
    if (IMAGE_CONTENT_TYPES.has(type)) return true;

    for (const [rawKey, child] of Object.entries(object)) {
        const key = rawKey.toLowerCase();
        if (IMAGE_INPUT_FIELDS.has(key) && hasImageReference(child)) return true;
        if (GEMINI_MEDIA_FIELDS.has(key) || key === 'mime_type' || key === 'mimetype') {
            const media = record(child);
            const mimeType =
                typeof child === 'string'
                    ? child
                    : (media.mime_type ?? media.mimeType ?? object.mime_type ?? object.mimeType);
            if (typeof mimeType !== 'string' || mimeType.toLowerCase().startsWith('image/')) return true;
        }
        if (hasImagePayloadInJson(child)) return true;
    }
    return false;
}

function hasImagePayloadInFormData(form: FormData): boolean {
    for (const [rawName, value] of form.entries()) {
        const name = rawName.toLowerCase();
        if (IMAGE_INPUT_FIELDS.has(name) && hasImageReference(value)) return true;
        if (typeof value !== 'string') return true;
    }
    return false;
}

function hasUnpriceableImageInput(path: string, body: BodyInit | null | undefined): boolean {
    if (/^\/v1\/images\/edits\/?$/.test(path)) return true;
    if (body instanceof FormData) return hasImagePayloadInFormData(body);
    if (typeof body !== 'string') return true;

    try {
        const parsed = JSON.parse(body);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
        return hasImagePayloadInJson(parsed);
    } catch {
        return true;
    }
}

function hasPricedImageInput(quote: PartnerModelPriceQuote): boolean {
    if (quote.basis !== 'native') return false;
    return quote.basePrices.some(
        ({ key, amount }) => (key === 'image_input' || key === 'image_cache_read') && amount > 0,
    );
}

type TokenGenerationProtocol = 'chat' | 'completion' | 'responses' | 'messages' | 'gemini';

function tokenGenerationProtocol(path: string): TokenGenerationProtocol | null {
    path = path.replace(/\/+$/, '');
    if (path === '/v1/chat/completions') return 'chat';
    if (path === '/v1/completions') return 'completion';
    if (path === '/v1/responses') return 'responses';
    if (path === '/v1/messages') return 'messages';
    if (/^\/v1beta\/(?:openai\/)?models\/[^/]+:(?:generateContent|streamGenerateContent)$/.test(path)) return 'gemini';
    return null;
}

function positiveIntegerField(object: Record<string, unknown>, field: string): number | null {
    if (!Object.hasOwn(object, field)) return null;
    const value = object[field];
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : NaN;
}

function explicitOutputLimit(protocol: TokenGenerationProtocol, body: Record<string, unknown>): number | null {
    const fields =
        protocol === 'chat'
            ? ['max_completion_tokens', 'max_tokens']
            : protocol === 'completion' || protocol === 'messages'
              ? ['max_tokens']
              : protocol === 'responses'
                ? ['max_output_tokens']
                : [];
    const configs = [record(body.generationConfig), record(body.generation_config)];
    const values =
        protocol === 'gemini'
            ? configs.flatMap((config) => [
                  positiveIntegerField(config, 'maxOutputTokens'),
                  positiveIntegerField(config, 'max_output_tokens'),
              ])
            : fields.map((field) => positiveIntegerField(body, field));
    const provided = values.filter((value) => value !== null);
    if (!provided.length || provided.some((value) => !Number.isSafeInteger(value) || value! <= 0)) return null;
    return Math.max(...(provided as number[]));
}

function candidatesAreSingle(protocol: TokenGenerationProtocol, body: Record<string, unknown>): boolean {
    const candidates = protocol === 'gemini' ? [record(body.generationConfig), record(body.generation_config)] : [body];
    const fields =
        protocol === 'gemini'
            ? ['candidateCount', 'candidate_count']
            : protocol === 'messages'
              ? []
              : protocol === 'completion'
                ? ['n', 'best_of']
                : ['n'];
    return candidates.every((candidate) =>
        fields.every((field) => !Object.hasOwn(candidate, field) || candidate[field] === 1),
    );
}

function requestsImageOutput(path: string, body: Record<string, unknown>): boolean {
    if (/^\/v1\/images\/generations\/?$/.test(path)) return true;
    const visit = (value: unknown): boolean => {
        if (Array.isArray(value)) return value.some(visit);
        if (!value || typeof value !== 'object') return false;
        const object = value as Record<string, unknown>;
        if (typeof object.type === 'string' && object.type.toLowerCase() === 'image_generation') return true;
        for (const [key, child] of Object.entries(object)) {
            if (['modalities', 'responsemodalities', 'response_modalities'].includes(key.toLowerCase())) {
                const modalities = Array.isArray(child) ? child : [child];
                if (modalities.some((modality) => typeof modality === 'string' && modality.toLowerCase() === 'image'))
                    return true;
            }
            if (visit(child)) return true;
        }
        return false;
    };
    return visit(body);
}

function isTokenPriced(quote: PartnerModelPriceQuote): boolean {
    return quote.basis === 'native' && !quote.basePrices.some((price) => price.unit === 'call');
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

const VIDEO_SUBMIT = /^\/(v1\/(videos(?:\/generations)?|video\/generations)|api\/v3\/contents\/generations\/tasks)\/?$/;
const VIDEO_QUERY =
    /^\/(v1\/(videos(?:\/generations)?|video\/generations|tasks)|api\/v3\/contents\/generations\/tasks)\/(task_[A-Za-z0-9_-]+)(?:\/content|\/artifacts(?:\/[^/]+)?)?\/?$/;
const AUDIO_MODEL = 'seed-audio-1.5';
const AUDIO_SUBMIT = /^\/v1\/audio\/generations\/?$/;
const AUDIO_QUERY = /^\/v1\/audio\/generations\/(task_[A-Za-z0-9_-]+)(?:\/artifacts(?:\/[^/]+)?)?\/?$/;
const RELAY_POST =
    /^\/(v1\/(chat\/completions|messages|responses|completions|embeddings|images\/(generations|edits)|audio\/(speech|transcriptions|translations|generations)|moderations)|v1beta\/(?:openai\/)?models\/[^/]+:[\w]+)\/?$/;
const ARK_TASK_PATH = '/api/v3/contents/generations/tasks';

function estimatedCny(
    quote: PartnerModelPriceQuote,
    body: Record<string, unknown>,
    plan: ReturnType<typeof partnerSeedancePlan>,
    outputLimit: number | null,
) {
    if (quote.basis === 'fixed_video_second') {
        const rawDuration = body.duration ?? body.seconds;
        const duration =
            typeof rawDuration === 'number' || (typeof rawDuration === 'string' && /^\d+$/.test(rawDuration))
                ? Number(rawDuration)
                : NaN;
        if (!Number.isSafeInteger(duration) || duration <= 0 || quote.nativeBaseRateCny === null)
            throw new PartnerPricingError('无法核对按秒视频的计费条件。', 400);
        return duration * quote.nativeBaseRateCny * quote.wholesaleRatio;
    }
    if (quote.basis === 'image_resolution') {
        const rawCount = body.n ?? 1;
        const count = typeof rawCount === 'string' && /^\d+$/.test(rawCount) ? Number(rawCount) : rawCount;
        if (
            typeof count !== 'number' ||
            !Number.isInteger(count) ||
            count < 0 ||
            count > 128 ||
            quote.nativeBaseRateCny === null
        )
            throw new PartnerPricingError('无法核对按次图片的生成数量。', 400);
        return (count || 1) * quote.nativeBaseRateCny * quote.wholesaleRatio;
    }
    if (quote.basis === 'official_video_token') {
        if (!plan || quote.officialRateCny === null) throw new PartnerPricingError('无法核对视频计费条件。', 400);
        const submitted =
            (estimateTokens(plan.resolution, plan.seconds) / 1e6) * quote.officialRateCny * quote.wholesaleRatio;
        const possible = Object.entries(quote.conditionRates ?? {}).flatMap(([condition, rate]) => {
            const [resolution, input] = condition.split('·');
            if (input !== (plan.hasVideo ? 'video' : 'none')) return [];
            if (resolution !== '480p' && resolution !== '720p' && resolution !== '1080p' && resolution !== '4k')
                return [];
            return [(estimateTokens(resolution, plan.seconds) / 1e6) * rate.officialRateCny * rate.wholesaleRatio];
        });
        return Math.max(submitted, ...possible) * (plan.hasVideo ? 1.5 : 1);
    }
    const fixed = quote.basePrices.filter((price) => price.unit === 'call');
    if (fixed.length)
        return Math.max(...fixed.map((price) => price.amount)) * (Number(body.n) || 1) * quote.wholesaleRatio;
    const tokenRate = Math.max(0, ...quote.basePrices.map((price) => price.amount));
    if (tokenRate <= 0) throw new PartnerPricingError('无法核对模型计费单位。', 503);
    const output =
        outputLimit ??
        Number(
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
                code:
                    code === 401
                        ? 'invalid_api_key'
                        : code === 402
                          ? 'partner_insufficient_balance'
                          : 'partner_relay_unavailable',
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
    if (!partner) return fetchWithCustomerPricingAdmission(req, url, init);
    const target = new URL(url);
    if (target.origin !== new URL(BASE).origin) throw new Error('Invalid partner relay origin');
    const path = target.pathname;
    const method = init.method ?? req.method;
    const videoTaskMatch = method === 'GET' ? VIDEO_QUERY.exec(path) : null;
    const audioTaskMatch = method === 'GET' ? AUDIO_QUERY.exec(path) : null;
    const taskId = videoTaskMatch?.[3] ?? audioTaskMatch?.[1];
    if (taskId) {
        const task = await prisma.partnerRequest.findFirst({
            where: { user_id: partner.user.id, tenant_id: partner.user.tenant_id!, task_id: taskId },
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
        const token = await getPartnerRelayToken(auth, task.billing_group, task.model);
        if (
            videoTaskMatch &&
            path.startsWith(`${ARK_TASK_PATH}/`) &&
            task.condition &&
            PARTNER_BILLING_GROUP.test(task.billing_group)
        )
            target.pathname = `${PARTNER_SEEDANCE_TASK_PATH}/${taskId}`;
        target.searchParams.delete('key');
        return fetch(target.href, { ...init, headers: relayHeaders(init, token.key), redirect: 'error' });
    }
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
        if (path.startsWith('/v1beta/')) throw new PartnerPricingError('请使用 /v1/models 查询代理可售模型。', 404);
        return fetch(url, init);
    }
    const audioTask = AUDIO_SUBMIT.test(path);
    const submittedTask = VIDEO_SUBMIT.test(path) || audioTask;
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
        resolution: plan?.resolution ?? (typeof body.size === 'string' ? body.size : undefined),
        hasVideo: plan?.hasVideo,
        forOwner: owner,
    });
    if (!quote) throw new PartnerPricingError('当前分组未开放此模型或价格条件。', 404);
    const fixedCall = quote.basePrices?.some((price) => price.unit === 'call') ?? false;
    if (audioTask && (model !== AUDIO_MODEL || quote.model !== AUDIO_MODEL || !fixedCall || quote.basis !== 'native'))
        throw new PartnerPricingError('音频生成仅支持已核验的按次计费模型。', 400);
    if (model === AUDIO_MODEL && !audioTask) throw new PartnerPricingError('请使用音频生成接口。', 400);
    if (audioTask && Object.hasOwn(body, 'n') && body.n !== 1)
        throw new PartnerPricingError('音频生成每次请求只能提交一个任务。', 400);
    if (quote.basis === 'image_resolution') {
        if (!/^\/v1\/images\/(?:generations|edits)\/?$/.test(path))
            throw new PartnerPricingError('请使用图片生成或编辑接口。', 400);
        // The pricing resolver already requires a size for tariffs without a default.
        if (init.body instanceof FormData && (init.body.getAll('size').length > 1 || init.body.getAll('n').length > 1))
            throw new PartnerPricingError('图片请求的尺寸和数量各限一个值。', 400);
    }
    if (hasPricedImageInput(quote) && hasUnpriceableImageInput(path, init.body))
        throw new PartnerPricingError('当前代理暂不能安全核验图片输入的预留费用。', 503);
    const tokenPriced = isTokenPriced(quote);
    const protocol = tokenPriced ? tokenGenerationProtocol(path) : null;
    const outputLimit = protocol ? explicitOutputLimit(protocol, body) : null;
    if (tokenPriced && requestsImageOutput(path, body))
        throw new PartnerPricingError('当前代理暂不能安全预留图片输出费用。', 503);
    if (tokenPriced && protocol) {
        if (!candidatesAreSingle(protocol, body))
            throw new PartnerPricingError('代理暂不支持一次请求生成多个候选结果。', 400);
        if (outputLimit === null) throw new PartnerPricingError('请提供有效的最大输出 token 数。', 400);
    }
    if (quote.basis === 'official_video_token' && !submittedTask)
        throw new PartnerPricingError('请使用视频生成接口。', 400);
    if (quote.basis === 'fixed_video_second') {
        if (!submittedTask || !/^\/v1\/(?:videos|video\/generations)\/?$/.test(path))
            throw new PartnerPricingError('请使用视频生成接口。', 400);
        const publicModel = sdSpecialPublicModelForSku(model);
        if (publicModel) {
            if (tier.newapi_group !== SD_SPECIAL_GROUP || !isActiveSdSpecialModel(publicModel))
                throw new PartnerPricingError('当前分组未开放此视频模型。', 404);
            const resolved = resolveSdSpecialVideoRequest(body, publicModel);
            if (resolved.error || resolved.body.model !== model)
                throw new PartnerPricingError(resolved.error || '无法核对按秒视频的型号规格。', 400);
        } else if (!quote.policy || !/^wan3\.0-(?:480p|720p|1080p)(?:-prime)?-官方版$/.test(model)) {
            throw new PartnerPricingError('当前分组未开放此视频模型。', 404);
        }
    }
    const estimateCny = estimatedCny(quote, body, plan, outputLimit);
    if (!Number.isFinite(estimateCny) || estimateCny < 0)
        throw new PartnerPricingError('请求的计费预估超出允许范围。', 400);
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
    const token = await getPartnerRelayToken(auth, billingGroup, model);
    const id = await reservePartnerRequest({
        tenantId: tenant.id,
        userId: partner.user.id,
        userLabel: partner.user.email,
        ownerCall: owner,
        newapiUserId: auth.userId,
        newapiUsername: remote.username,
        newapiTokenId: token.tokenId,
        newapiTokenName: token.name,
        originalNewapiTokenId: original.token.id,
        billingGroup,
        quote,
        estimateCny,
        priceRevision: tenant.price_revision,
    });
    if (
        path.replace(/\/$/, '') === ARK_TASK_PATH &&
        quote.basis === 'official_video_token' &&
        PARTNER_BILLING_GROUP.test(billingGroup)
    )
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
