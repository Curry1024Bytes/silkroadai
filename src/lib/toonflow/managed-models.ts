import 'server-only';
import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { PLATFORM_TENANT_ID } from '@/lib/admin/tenant-scope';
import { loadBrowserCatalog } from '@/lib/models/catalog-browser';
import { loadCatalogMeta } from '@/lib/models/machine-catalog';
import { loadPartnerPriceDisplay } from '@/lib/partner/display-pricing';
import { getModelGroupMap } from '@/lib/chat/model-groups';
import { getOrCreateSystemToken } from '@/lib/newapi/system-token';
import { PORTAL_SELF_V1_BASE } from '@/lib/seedance/tools-proxy-base';
import { isSdSpecialLegacyModel } from '@/lib/sd-special-video';
import { categorizeByType, HIDDEN_MODELS } from '@/lib/models/categorize';
import { catalogDetailLines, parseCatalogBillingDetails } from '@/lib/models/catalog-pricing-details';
import { tieredPricingConditionLabel } from '@/lib/models/tiered-pricing-details';
import { sniffImageBytes } from '@/lib/image/transcode';
import { CUSTOMER_API_BASE_URL } from '@/lib/public-config';
import { getToonflowConfig, identifyWorkspace } from './access';
import { resolveActiveStudioAccount } from './grants';
import { loadStudioProfiles } from './studio-settings';
import { isPartnerTenant } from '@/lib/partner/group';
import { imageOptions, suggestedKind } from './capabilities';
import { audioRate, studioImageRequest, studioAudioRequest } from './media-requests';
import { type VideoRoute, pricedVideoOptions, studioVideoRequest, studioVideoRoutes } from './video-models';

const TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SUBMISSION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SUBMISSION_STATE_HEADER = 'X-LLmRoute-Submission-State';
const CHECK_USAGE = '请核对原任务及“设置 → 账号与余额 → 消费记录”，避免重复提交。';
const BODY_LIMIT = 16 * 1024 * 1024;
const MEDIA_LIMIT = 100 * 1024 * 1024;
type Kind = 'image' | 'video' | 'audio';
type Account = { id: string; tenant_id: string | null; forOwner?: boolean };
type JsonObject = Record<string, unknown>;

function error(message: string, status: number) {
    return NextResponse.json(
        { error: { message, type: 'studio_model_error' } },
        { status, headers: { 'Cache-Control': 'no-store' } },
    );
}

function notSubmitted(message: string, status: 400 | 403 | 413) {
    const result = error(message, status);
    result.headers.set(SUBMISSION_STATE_HEADER, 'not_submitted');
    return result;
}

// A timeout, duplicate claim or client disconnect can still leave a running task.
function isSubmissionRefused(status: number | null) {
    return status !== null && status >= 400 && status < 500 && ![408, 409, 499].includes(status);
}

function record(value: unknown): JsonObject {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {};
}

async function readBytes(stream: ReadableStream<Uint8Array> | null, max: number) {
    if (!stream) return Buffer.alloc(0);
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > max) throw new Error('body_too_large');
            chunks.push(value);
        }
        return Buffer.concat(chunks, length);
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

async function readJson(req: NextRequest) {
    if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
        throw new Error('content_type');
    if (Number(req.headers.get('content-length')) > BODY_LIMIT) throw new Error('body_too_large');
    const bytes = await readBytes(req.body, BODY_LIMIT);
    let parsed: unknown;
    try {
        parsed = JSON.parse(bytes.toString('utf8'));
    } catch {
        throw new Error('invalid_json');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid_json');
    return parsed as JsonObject;
}

// The public catalog guesses the type from the slug. A configured media ID may
// have the default chat label. Explicit contradictory media types stay blocked.
function matchesMediaType(kind: Kind, type: unknown) {
    if (type === 'chat') return true;
    if (kind === 'image') return type == null || type === 'image-gen';
    return type === kind;
}

type StudioRoute = {
    id: string;
    group: string;
    tier: string;
    groupId: string;
    groupName: string;
    selectionId: string;
    video?: VideoRoute;
};

async function routesFor(account: Account) {
    const [map, profiles] = await Promise.all([
        getModelGroupMap(account.tenant_id, account.id, 'studio'),
        loadStudioProfiles(),
    ]);
    const groups = new Map<string, { name: string; tier: string; models: Map<string, { group: string }> }>();
    for (const [id, info] of map) {
        for (const { group, name, tier } of info.choices ?? [
            { group: info.group, name: info.group, tier: info.group },
        ]) {
            let entry = groups.get(group);
            if (!entry) {
                entry = { name, tier, models: new Map() };
                groups.set(group, entry);
            }
            entry.models.set(id, { group });
        }
    }
    const routes = new Map<string, StudioRoute>();
    const legacy = new Map<string, StudioRoute | null>();
    for (const [group, { name, tier, models }] of groups) {
        const groupId = createHash('sha256')
            .update(JSON.stringify([account.tenant_id, tier, group]))
            .digest('hex')
            .slice(0, 24);
        const videos = studioVideoRoutes(models, profiles);
        for (const id of new Set([...models.keys(), ...videos.keys()])) {
            if (HIDDEN_MODELS.has(id) || isSdSpecialLegacyModel(id)) continue;
            const profile = profiles.get(id);
            const type = categorizeByType(id);
            const video = videos.get(id);
            if (profile?.kind === 'audio' && isPartnerTenant(account.tenant_id) && id !== 'seed-audio-1.5') continue;
            const text = !profiles.has(id) && !suggestedKind(id) && (type === 'chat' || type === 'vision');
            if (!video && !text && profile?.kind !== 'image' && profile?.kind !== 'audio') continue;
            // Toonflow persists a provider/model pair. Use a stable identity even if a
            // second group is added later or the operator renames the display label.
            const selectionId = 'lr-' + groupId + '-' + createHash('sha256').update(id).digest('hex').slice(0, 24);
            const route = { id, group, tier, groupId, groupName: name || group, selectionId, video };
            routes.set(selectionId, route);
            legacy.set(id, legacy.has(id) ? null : route);
        }
    }
    return { routes, legacy, profiles };
}

async function token(account: Account, group: string) {
    return getOrCreateSystemToken(account.id, group, account.tenant_id, true);
}

async function relay(path: string, key: string, method: string, body?: JsonObject, signal?: AbortSignal) {
    return fetch(PORTAL_SELF_V1_BASE + '/v1/' + path, {
        method,
        headers: {
            Authorization: 'Bearer ' + key,
            Accept:
                method === 'POST' && body?.stream === true
                    ? 'text/event-stream'
                    : 'application/json, video/mp4, audio/*',
            ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(650_000)]) : AbortSignal.timeout(650_000),
    });
}

function response(upstream: Response) {
    const headers = new Headers({ 'Cache-Control': 'no-store' });
    for (const name of ['content-type', 'x-request-id', 'x-oneapi-request-id']) {
        const value = upstream.headers.get(name);
        if (value) headers.set(name, value);
    }
    if (upstream.status >= 300 && upstream.status < 400) {
        void upstream.body?.cancel().catch(() => {});
        return error('模型服务返回未批准的重定向。', 502);
    }
    return new NextResponse(upstream.body, { status: upstream.status, headers });
}

function priceLabel(pricing: unknown): string | undefined {
    const price = record(pricing);
    const details = record(price.billing_details);
    const rate = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
    if (details.mode === 'media' && details.unit === 'cny_per_second' && !details.scheduled_discount) {
        const resolutions = record(details.resolution_prices);
        if (rate(resolutions['480p']) && rate(resolutions['720p'])) {
            return '480p ¥' + resolutions['480p'] + '/秒 · 720p ¥' + resolutions['720p'] + '/秒';
        }
    }
    if (details.mode) {
        const parsed = parseCatalogBillingDetails(details);
        if (parsed && parsed.mode !== 'tiered_token') return catalogDetailLines(parsed).join(' · ');
        if (parsed?.mode === 'tiered_token') {
            return parsed.tiers
                .map(
                    (tier) =>
                        `${tieredPricingConditionLabel(tier)} 输入 ¥${tier.rates.input} · 输出 ¥${tier.rates.output} / 百万 token`,
                )
                .join(' · ');
        }
        return '按模型定价明细计费';
    }
    if (rate(price.per_image_cny)) return '¥' + price.per_image_cny + '/张';
    if (rate(price.input_cny_per_1m) && rate(price.output_cny_per_1m)) {
        return '¥' + price.input_cny_per_1m + '/百万输入 token · ¥' + price.output_cny_per_1m + '/百万输出 token';
    }
}

function imagePriceLabel(pricing: unknown): string | undefined {
    const price = record(pricing);
    if (price.billing_details != null) {
        const details = parseCatalogBillingDetails(price.billing_details);
        if (details?.mode === 'component_token' || (details?.mode === 'media' && details.unit !== 'cny_per_second'))
            return catalogDetailLines(details).join(' · ');
        return undefined;
    }
    return priceLabel(pricing);
}

async function readCatalog(key: string, signal: AbortSignal) {
    const upstream = await relay('models', key, 'GET', undefined, signal);
    if (!upstream.ok) throw new Error('catalog unavailable');
    const data = record(await upstream.json()).data;
    return Array.isArray(data) ? data.map(record) : [];
}

async function listModels(account: Account) {
    const { routes, profiles } = await routesFor(account);
    const headers = { 'Cache-Control': 'no-store' };
    if (!routes.size) return NextResponse.json({ object: 'list', data: [] }, { headers });
    // Read account prices in one pass. Resolving a private key for every visible
    // group here exhausts the per-account quota for key reads on a cold start.
    const partner = await loadPartnerPriceDisplay(account.tenant_id, { forOwner: account.forOwner === true });
    if (isPartnerTenant(account.tenant_id) && !partner) throw new Error('partner catalog unavailable');
    const [catalog, metadata] = await Promise.all([
        loadBrowserCatalog(account.id, { partner, useNewApiGroupNames: true }),
        loadCatalogMeta(),
    ]);
    const prices = new Map(catalog.models.map((model) => [model.slug, model.pricesByTier]));
    const groupLabels = new Map(catalog.tiers.map((tier) => [tier.key, tier.label]));
    const data = [...routes.values()].flatMap(({ id, tier, groupId, groupName, selectionId, video }) => {
        const pricing = prices.get(id)?.[tier];
        if (!pricing) return [];
        const info = metadata.get(id);
        const meta = {
            type: categorizeByType(id),
            tier,
            display_name: info?.display_name ?? id,
            context_window: info?.context_window ?? undefined,
            pricing,
        };
        const profile = profiles.get(id);
        const image = profile?.kind === 'image';
        const audio = profile?.kind === 'audio';
        const ratePerCall = audio ? audioRate(record(meta.pricing).billing_details) : null;
        if (profile && !matchesMediaType(profile.kind, meta.type)) return [];
        if (audio && ratePerCall == null) return [];
        const options = video && pricedVideoOptions(id, video, record(meta.pricing).billing_details);
        if (video && !options?.length) return [];
        const label = audio
            ? `¥${ratePerCall}/次`
            : options
              ? options
                    .map(
                        ({ resolution, rate, unit }) =>
                            `${resolution} ¥${rate}/${unit === 'cny_per_second' ? '秒' : '百万 token'}`,
                    )
                    .join(' · ')
              : image
                ? imagePriceLabel(meta.pricing)
                : priceLabel(meta.pricing);
        if (image && label === undefined) return [];
        return [
            {
                id,
                selection_id: selectionId,
                group_id: groupId,
                group_name: groupLabels.get(tier) || groupName,
                modality: profile?.kind ?? 'text',
                ...(image ? { image_options: imageOptions(profile) } : {}),
                ...(audio ? { audio_rate: ratePerCall } : {}),
                ...(profile ? { supports_reference: profile.reference } : {}),
                ...(profile?.kind === 'video' ? { supports_reference_audio: profile.referenceAudio } : {}),
                ...(video?.profile?.audio !== undefined ? { audio: video.profile.audio } : {}),
                ...(options ? { video_options: options } : {}),
                object: 'model',
                owned_by: 'llmroute',
                display_name: meta.display_name ?? id,
                context_window: meta.context_window,
                price_label: label,
                pricing: meta.pricing ?? null,
                silkroadai: meta,
            },
        ];
    });
    return NextResponse.json({ object: 'list', data }, { headers });
}

function taskKey(account: Account, kind: Kind, taskId: string) {
    return { kind, task_id: taskId, user_id: account.id, tenant_id: account.tenant_id ?? PLATFORM_TENANT_ID };
}

function submissionKey(account: Account, id: string) {
    return { id, user_id: account.id, tenant_id: account.tenant_id ?? PLATFORM_TENANT_ID };
}

async function findSubmission(account: Account, id: string, workspaceId?: string) {
    const row = await prisma.toonflowModelSubmission.findUnique({
        where: { id_user_id_tenant_id: submissionKey(account, id) },
    });
    if (!row || row.workspace_id !== (workspaceId ?? null)) return null;
    return row;
}

async function acceptTask(
    upstream: Response,
    account: Account,
    kind: Kind,
    group: string,
    workspaceId?: string,
    submissionId?: string,
) {
    const submitted = submissionId ? submissionKey(account, submissionId) : undefined;
    const requestId = upstream.headers.get('x-oneapi-request-id') || upstream.headers.get('x-request-id');
    if (submitted) {
        // Keep a response correlation even if its body cannot be decoded or the provider has no task ID.
        await prisma.toonflowModelSubmission.update({
            where: { id_user_id_tenant_id: submitted },
            data: { request_id: requestId, status_code: upstream.status },
        });
    }
    if (!upstream.ok) {
        const result = response(upstream);
        if (isSubmissionRefused(upstream.status)) result.headers.set(SUBMISSION_STATE_HEADER, 'rejected');
        return result;
    }
    let payload: JsonObject;
    try {
        const bytes = await readBytes(upstream.body, BODY_LIMIT);
        payload = record(JSON.parse(bytes.toString('utf8')));
    } catch {
        return error('任务可能已受理，无法读取响应。' + CHECK_USAGE, 502);
    }
    const id = kind === 'image' ? record(payload.data).task_id : payload.id;
    if (typeof id !== 'string' || !TASK_ID.test(id))
        return error('任务可能已受理，返回的任务 ID 无效。' + CHECK_USAGE, 502);
    const key = taskKey(account, kind, id);
    try {
        await prisma.$transaction(async (tx) => {
            const row = await tx.toonflowModelTask.upsert({
                where: { kind_task_id_user_id_tenant_id: key },
                create: { ...key, group, ...(workspaceId ? { workspace_id: workspaceId } : {}) },
                update: {},
                select: { group: true, workspace_id: true },
            });
            if (row.group !== group || (workspaceId && row.workspace_id !== workspaceId))
                throw new Error('task scope conflict');
            if (submitted) {
                await tx.toonflowModelSubmission.update({
                    where: { id_user_id_tenant_id: submitted },
                    data: { task_id: id },
                });
            }
        });
    } catch {
        return error(`任务已受理，但任务记录保存失败，请保留任务 ID ${id}。` + CHECK_USAGE, 503);
    }
    const headers = new Headers({ 'Cache-Control': 'no-store' });
    if (requestId) headers.set('X-Request-Id', requestId);
    return NextResponse.json(payload, { status: upstream.status, headers });
}

async function imageContent(upstream: Response, taskId: string) {
    if (!upstream.ok) return response(upstream);
    const bytes = await readBytes(upstream.body, MEDIA_LIMIT);
    const payload = record(JSON.parse(bytes.toString('utf8')));
    const task = record(payload.data);
    const result = record(task.data);
    if (task.status === 'SUCCESS') {
        const items = Array.isArray(result.data) ? result.data.map(record) : [];
        for (const item of items) {
            const uri =
                typeof item.url === 'string'
                    ? /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(item.url)
                    : null;
            const b64 = typeof item.b64_json === 'string' && item.b64_json ? item.b64_json : uri?.[2];
            const format = b64 && sniffImageBytes(Buffer.from(b64, 'base64'));
            delete item.url;
            if (b64 && format) {
                item.b64_json = b64;
                result.output_format = format;
            } else {
                delete item.b64_json;
            }
        }
        result.data = items;
        if (!items.some((item) => item.b64_json)) {
            task.delivery_error = `图片已生成，当前工作台无法读取图片内容。请保留任务 ID ${taskId}。` + CHECK_USAGE;
        }
    }
    return NextResponse.json(payload, { status: upstream.status, headers: { 'Cache-Control': 'no-store' } });
}

async function videoContent(upstream: Response, taskId: string, key: string, signal: AbortSignal) {
    if ([301, 302, 303, 307, 308].includes(upstream.status)) {
        const location = upstream.headers.get('location');
        await upstream.body?.cancel().catch(() => {});
        // The existing video-cache endpoint serves the verified task ID. Never
        // follow a model provider's arbitrary URL with the customer's credential.
        const expected = CUSTOMER_API_BASE_URL + '/v1/video-cache/' + taskId + '.mp4';
        if (location !== expected)
            return error(`视频已生成，当前工作台尚无法读取该媒体地址。请保留任务 ID ${taskId}。` + CHECK_USAGE, 502);
        upstream = await relay('video-cache/' + taskId + '.mp4', key, 'GET', undefined, signal);
    }
    if (!upstream.ok) return response(upstream);
    if (upstream.headers.get('content-type')?.split(';')[0].trim() !== 'video/mp4') {
        await upstream.body?.cancel().catch(() => {});
        return error('视频内容尚未就绪。', 502);
    }
    if (Number(upstream.headers.get('content-length')) > MEDIA_LIMIT) {
        await upstream.body?.cancel().catch(() => {});
        return error('视频超过工作台的文件大小上限。', 413);
    }
    const bytes = await readBytes(upstream.body, MEDIA_LIMIT);
    return new NextResponse(new Uint8Array(bytes), {
        status: 200,
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(bytes.length), 'Cache-Control': 'no-store' },
    });
}

export async function handleManagedModels(req: NextRequest, segments: string[]) {
    const config = getToonflowConfig();
    const userId = config && !config.selfService && identifyWorkspace(req.headers, config);
    if (
        !userId ||
        process.env.TOONFLOW_MANAGED_MODELS_ENABLED !== 'true' ||
        req.headers.get('x-toonflow-model-service') !== '1'
    )
        return error('模型服务暂不可用。', 404);
    return handleManagedModelsForUser(req, segments, userId);
}

/** Only internal routes may invoke this after validating the workspace binding. */
export async function handleManagedModelsForUser(
    req: NextRequest,
    segments: string[],
    userId: string,
    tenantId?: string,
    workspaceId?: string,
) {
    if (process.env.TOONFLOW_MANAGED_MODELS_ENABLED !== 'true') return error('模型服务暂不可用。', 404);
    const account = await resolveActiveStudioAccount(userId);
    if (!account) return error('请从 Portal 重新进入创作工作台。', 401);
    if (tenantId && (account.tenant_id ?? PLATFORM_TENANT_ID) !== tenantId) return error('模型服务暂不可用。', 403);

    const path = segments.join('/');
    const search = req.nextUrl.search;
    try {
        if (req.method === 'GET' && path === 'models' && !search) return await listModels(account);
        if (req.method === 'POST') {
            const isText = path === 'chat/completions' && !search;
            const isImage = ['images/generations', 'images/edits'].includes(path) && search === '?async=true';
            const isVideo = ['videos', 'video/generations'].includes(path) && !search;
            const isAudio = path === 'audio/generations' && !search;
            if (!isText && !isImage && !isVideo && !isAudio) return error('该模型接口未开放。', 404);
            const rejectInput = isText ? error : notSubmitted;
            let body: JsonObject;
            try {
                body = await readJson(req);
            } catch (err) {
                if (err instanceof Error && ['content_type', 'invalid_json', 'body_too_large'].includes(err.message))
                    return rejectInput('请求格式或大小无效。', err.message === 'body_too_large' ? 413 : 400);
                throw err;
            }
            const submissionId = body.studio_submission_id;
            if (
                submissionId !== undefined &&
                (isText || typeof submissionId !== 'string' || !SUBMISSION_ID.test(submissionId))
            )
                return rejectInput('工作台任务标识无效。', 400);
            delete body.studio_submission_id;
            if (submissionId && (await findSubmission(account, submissionId, workspaceId)))
                return error('该工作台已登记提交，待核对原任务。', 409);
            const selection = body.model;
            if (typeof selection !== 'string' || isSdSpecialLegacyModel(selection))
                return rejectInput('该模型未在工作台开放。', 400);
            const { routes, legacy, profiles } = await routesFor(account);
            const route = routes.get(selection) ?? legacy.get(selection);
            if (route === null) return error('该型号有多个计费分组，请重新选择分组和模型。', 409);
            const expectedModel = route?.id ?? selection;
            const profile = profiles.get(expectedModel);
            const kind: Kind = isImage ? 'image' : isAudio ? 'audio' : 'video';
            if (isText ? profiles.has(expectedModel) || !!suggestedKind(expectedModel) : profile?.kind !== kind)
                return rejectInput('该模型未在工作台开放。', 400);
            if (!route) return rejectInput('所选分组或模型已不可用，请重新选择。', 403);
            const { group } = route;
            body.model = expectedModel;
            const key = await token(account, group);
            if (isText && routes.has(selection)) {
                const catalog = await readCatalog(key, req.signal);
                if (!catalog.some((item) => item.id === expectedModel)) return error('所选分组已无此模型。', 403);
            }
            if (!isText && profile) {
                // Recheck the exact account and group before claiming a potentially billable submission.
                const catalog = await readCatalog(key, req.signal);
                const model = catalog.find((item) => item.id === expectedModel);
                const meta = record(model?.silkroadai);
                if (!model || !matchesMediaType(profile.kind, meta.type))
                    return rejectInput('当前账号没有可用的模型或对应协议。', 403);
                if (profile.kind === 'image') {
                    if (imagePriceLabel(meta.pricing) === undefined)
                        return rejectInput('当前账号没有可用图片模型价格或路由。', 403);
                    const request = studioImageRequest(body, profile, path === 'images/edits');
                    if (!request) return rejectInput('图片参数与当前模型配置不符。', 400);
                    body = request;
                } else if (profile.kind === 'audio') {
                    if (audioRate(record(meta.pricing).billing_details) == null)
                        return rejectInput('当前账号没有可用音频模型价格或路由。', 403);
                    const request = studioAudioRequest(body, profile.reference);
                    if (!request) return rejectInput('音频参数与当前模型配置不符。', 400);
                    body = request;
                } else {
                    const options =
                        route.video &&
                        pricedVideoOptions(expectedModel, route.video, record(meta.pricing).billing_details);
                    if (!options?.length) return rejectInput('当前账号没有可用视频模型价格或路由。', 403);
                    const request = studioVideoRequest(body, options, profile);
                    if (!request) return rejectInput('视频参数或参考图无效，请按当前型号的可用规格重新选择。', 400);
                    body = request;
                }
            }
            if (submissionId) {
                // Claim once in PostgreSQL before sending a potentially charged generation. Retain
                // the claim on ambiguous transport errors and let the client query it later.
                const claimed = await prisma.toonflowModelSubmission.createMany({
                    data: {
                        ...submissionKey(account, submissionId),
                        workspace_id: workspaceId,
                        kind,
                        group,
                    },
                    skipDuplicates: true,
                });
                if (!claimed.count) return error('该工作台已登记提交，待核对原任务。', 409);
            }
            // Once forwarded, never retry generation or chat automatically.
            const upstream = await relay(
                (isVideo ? 'videos' : path) + search,
                key,
                'POST',
                body,
                isText ? req.signal : undefined,
            );
            if (isText) return response(upstream);
            return await acceptTask(upstream, account, kind, group, workspaceId, submissionId);
        }
        if (req.method === 'GET' && !search) {
            if (segments.length === 2 && segments[0] === 'studio-submissions' && SUBMISSION_ID.test(segments[1])) {
                const row = await findSubmission(account, segments[1], workspaceId);
                if (!row) return error('未找到该工作台提交记录。', 404);
                return NextResponse.json(
                    {
                        kind: row.kind,
                        task_id: row.task_id,
                        request_id: row.request_id,
                        status_code: row.status_code,
                        ...(row.task_id === null && isSubmissionRefused(row.status_code)
                            ? { submission_outcome: 'rejected' }
                            : {}),
                    },
                    { headers: { 'Cache-Control': 'no-store' } },
                );
            }
            const match =
                /^(images\/tasks|videos|audio\/generations)\/([A-Za-z0-9_-]{1,128})(\/content|\/artifacts\/audio)?$/.exec(
                    path,
                );
            if (!match) return error('该模型接口未开放。', 404);
            const kind: Kind = match[1] === 'images/tasks' ? 'image' : match[1] === 'videos' ? 'video' : 'audio';
            if (
                match[3] &&
                !(
                    (kind === 'video' && match[3] === '/content') ||
                    (kind === 'audio' && match[3] === '/artifacts/audio')
                )
            )
                return error('该模型接口未开放。', 404);
            const id = match[2];
            const row = await prisma.toonflowModelTask.findUnique({
                where: { kind_task_id_user_id_tenant_id: taskKey(account, kind, id) },
                select: { group: true, workspace_id: true },
            });
            if (!row || (workspaceId && row.workspace_id && row.workspace_id !== workspaceId)) {
                return error('未找到该工作台任务。', 404);
            }
            const key = await token(account, row.group);
            const upstream = await relay(path, key, 'GET', undefined, req.signal);
            if (kind === 'audio') {
                if (!match[3] || !upstream.ok) return response(upstream);
                const mime = upstream.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
                if (!mime || !/^audio\/(mpeg|wav|ogg|webm|flac|aac|mp4|opus)$/.test(mime)) {
                    await upstream.body?.cancel();
                    return error('该任务没有可读取的音频文件。', 502);
                }
                const bytes = await readBytes(upstream.body, MEDIA_LIMIT);
                return new NextResponse(new Uint8Array(bytes), {
                    headers: { 'Content-Type': mime, 'Cache-Control': 'no-store' },
                });
            }
            if (kind === 'image') return await imageContent(upstream, id);
            return match[3] ? await videoContent(upstream, id, key, req.signal) : response(upstream);
        }
        return error('该模型接口未开放。', 404);
    } catch (err) {
        if (err instanceof Error && err.message === 'body_too_large') return error('请求格式或大小无效。', 413);
        return error(req.method === 'POST' ? '模型请求结果未知。' + CHECK_USAGE : '模型服务暂时不可用。', 502);
    }
}
