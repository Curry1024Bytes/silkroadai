// AIGAS Seedance catalog snapshot from /api/pricing, pricing_version
// f67279ee4584df778ca0dbe4c78f0429. Keep only exact upstream IDs.
// Expanded entries stay hidden until live tests and pricing setup are approved.
const models = {
    'sd-2-fast-480': ['480p', 4, 15],
    'sd-2-fast-480-novideo': ['480p', 4, 15],
    'sd-2-fast-720': ['720p', 4, 15],
    'sd-2-fast-720-novideo': ['720p', 4, 15],
    'sd-2-mini-480': ['480p', 5, 15],
    'sd-2-mini-480-novideo': ['480p', 4, 15],
    'sd-2-mini-720': ['720p', 4, 15],
    'sd-2-mini-720-novideo': ['720p', 4, 15],
    'sd-2-vip-1080': ['1080p', 4, 15],
    'sd-2-vip-480': ['480p', 4, 15],
    'sd-2-vip-480-novideo': ['480p', 4, 15],
    'sd-2-vip-4k': ['4k', 4, 15],
    'sd-2-vip-720': ['720p', 5, 15],
    'sd-2-vip-720-novideo': ['720p', 4, 15],
    'sd-2.0-fast-官方版-480p': ['480p', 5, 15],
    'sd-2.0-fast-官方版-720p': ['720p', 5, 15],
    'sd-2.0-mini-官方版-480p': ['480p', 4, 15],
    'sd-2.0-mini-官方版-720p': ['720p', 4, 15],
    'sd-2.0-官方版-480p': ['480p', 4, 15],
    'sd-2.0-官方版-720p': ['720p', 4, 15],
    'sd-2.5-1080P': ['1080p', 4, 30],
    'sd-2.5-1080P-novideo': ['1080p', 4, 30],
    'sd-2.5-480P': ['480p', 4, 30],
    'sd-2.5-480P-novideo': ['480p', 4, 30],
    'sd-2.5-480P-限时特价': ['480p', 4, 30],
    'sd-2.5-4k': ['4k', 4, 30],
    'sd-2.5-720P': ['720p', 4, 30],
    'sd-2.5-720P-novideo': ['720p', 4, 30],
    'sd-2.5-720P-限时特价': ['720p', 4, 30],
    'sd-2.5-flash-480-novideo': ['480p', 4, 30],
    'sd-2.5-flash-480P': ['480p', 4, 30],
    'sd-2.5-官方版-480p': ['480p', 4, 30],
    'sd-2.5-官方版-720p': ['720p', 4, 30],
};

// Models missing from the previous plugin catalog. The snapshot advertises 14
// additional per-second models and 6 per-request models. `references` mirrors
// the provider's public generation_capabilities.video.references limits.
const expandedModels = {
    'sd-2-vip-1080-novideo': {
        resolutions: ['1080p'],
        min: 4,
        max: 15,
        billing: 'per_second',
        promptMax: 15000,
        references: { images: 9, videos: 0, audios: 3, total: 15 },
    },
    // Upstream currently labels this model "4k" in its name/description but
    // reports 720p in generation_capabilities. Do not silently guess 4k.
    'sd-2-vip-4k-novideo': {
        resolutions: ['720p'],
        min: 4,
        max: 15,
        billing: 'per_second',
        promptMax: 5000,
        references: { images: 9, videos: 0, audios: 3, total: 15 },
    },
    'sd-2.5-4K-novideo': {
        resolutions: ['4k'],
        min: 4,
        max: 30,
        billing: 'per_second',
        promptMax: 15000,
        references: { images: 30, videos: 0, audios: 10, total: 50 },
    },
    'sd-2.5-官方版-1080p': {
        resolutions: ['1080p'],
        min: 4,
        max: 30,
        billing: 'per_second',
        promptMax: 15000,
        references: { images: 30, videos: 10, audios: 10, total: 50 },
    },
    'sd-2.6-1080': {
        resolutions: ['1080p'],
        min: 4,
        max: 30,
        billing: 'per_second',
        promptMax: 15000,
        references: { images: 30, videos: 10, audios: 10, total: 50 },
    },
    'sd-2.6-1080-novideo': {
        resolutions: ['1080p'],
        min: 4,
        max: 30,
        billing: 'per_second',
        promptMax: 15000,
        references: { images: 30, videos: 0, audios: 10, total: 40 },
    },
    'sd-2.6-4k': {
        resolutions: ['4k'],
        min: 4,
        max: 30,
        billing: 'per_second',
        promptMax: 15000,
        references: { images: 30, videos: 10, audios: 10, total: 50 },
    },
    'sd-2.6-4k-novideo': {
        resolutions: ['4k'],
        min: 4,
        max: 30,
        billing: 'per_second',
        promptMax: 15000,
        references: { images: 30, videos: 0, audios: 10, total: 40 },
    },
    'sd-2.6-720': {
        resolutions: ['720p'],
        min: 4,
        max: 30,
        billing: 'per_second',
        promptMax: 15000,
        references: { images: 30, videos: 10, audios: 10, total: 50 },
    },
    'sd-2.6-720-novideo': {
        resolutions: ['720p'],
        min: 4,
        max: 30,
        billing: 'per_second',
        promptMax: 15000,
        references: { images: 30, videos: 0, audios: 10, total: 40 },
    },
    'sd-2.6-flash-1080': {
        resolutions: ['1080p'],
        min: 4,
        max: 30,
        billing: 'per_second',
        promptMax: 15000,
        references: { images: 10, videos: 5, audios: 5, total: 20 },
    },
    'sd-2.6-flash-1080-novideo': {
        resolutions: ['1080p'],
        min: 4,
        max: 30,
        billing: 'per_second',
        promptMax: 15000,
        references: { images: 10, videos: 0, audios: 5, total: 15 },
    },
    'sd-2.6-flash-720': {
        resolutions: ['720p'],
        min: 4,
        max: 30,
        billing: 'per_second',
        promptMax: 15000,
        references: { images: 10, videos: 5, audios: 5, total: 20 },
    },
    'sd-2.6-flash-720-novideo': {
        resolutions: ['720p'],
        min: 4,
        max: 30,
        billing: 'per_second',
        promptMax: 15000,
        references: { images: 10, videos: 0, audios: 5, total: 20 },
    },
};

const noVideoReferenceModels = new Set(['sd-2-vip-1080', 'sd-2-vip-4k', 'sd-2.5-4k']);
const aspectRatios = new Set(['16:9', '4:3', '1:1', '3:4', '9:16', '21:9']);
const noUltrawideModels = new Set(['sd-2.5-官方版-480p', 'sd-2.5-官方版-720p']);
const noWatermarkModels = new Set([
    'sd-2.0-官方版-720p',
    'sd-2.5-480P',
    'sd-2.5-720P',
    'sd-2.5-480P-限时特价',
    'sd-2.5-720P-限时特价',
    'sd-2.5-flash-480P',
    'sd-2.5-flash-480-novideo',
    'sd-2.5-官方版-480p',
    'sd-2.5-官方版-720p',
]);
const baseUrl = 'https://www.aigasapi.com';

export const meta = {
    apiVersion: 1,
    key: 'aigas-seedance',
    name: 'AIGAS Seedance',
    version: '0.3.1',
    author: { name: 'LLmRoute' },
    auth: 'api_key',
    baseUrl,
    models: [...Object.keys(models), ...Object.keys(expandedModels)],
    fetchMode: 'per_task',
    protocols: ['openai_video'],
    usageSchema: {
        seconds: { type: 'number', unit: 'second', description: { en: 'Output duration', zh: '成片时长' } },
    },
    usageExamples: [{ label: '5s', facts: { seconds: 5 } }],
};

function validateReferences(model, request, limits) {
    for (const field of ['references', 'images', 'videos', 'audios']) {
        if (request[field] != null && !Array.isArray(request[field])) throw new Error(`${field} must be an array`);
    }
    if (request.references != null && [request.images, request.videos, request.audios].some((item) => item != null)) {
        throw new Error('Use references or images/videos/audios');
    }
    const counts = { image: 0, video: 0, audio: 0 };
    if (request.references != null) {
        for (const reference of request.references) {
            if (!reference || typeof reference !== 'object' || Array.isArray(reference)) {
                throw new Error('references must contain reference objects');
            }
            if (
                typeof reference.type !== 'string' ||
                !Object.hasOwn(counts, reference.type) ||
                typeof reference.url !== 'string' ||
                !reference.url.trim()
            ) {
                throw new Error('references contain an unsupported type or URL');
            }
            counts[reference.type]++;
        }
    } else {
        for (const field of ['images', 'videos', 'audios']) {
            if (request[field]?.some((url) => typeof url !== 'string' || !url.trim())) {
                throw new Error(`${field} must contain non-empty URLs`);
            }
        }
        counts.image = request.images?.length ?? 0;
        counts.video = request.videos?.length ?? 0;
        counts.audio = request.audios?.length ?? 0;
    }
    if (
        limits &&
        (counts.image > limits.images ||
            counts.video > limits.videos ||
            counts.audio > limits.audios ||
            counts.image + counts.video + counts.audio > limits.total)
    ) {
        throw new Error('Reference count exceeds the public AIGAS model capabilities');
    }
    if (counts.video && (model.endsWith('-novideo') || noVideoReferenceModels.has(model))) {
        throw new Error('Video references are unavailable for this model');
    }
}

function integerSeconds(value) {
    if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds : null;
}

function validateRequest(model, request) {
    if (
        typeof model !== 'string' ||
        (!Object.hasOwn(models, model) && !Object.hasOwn(expandedModels, model)) ||
        !request ||
        typeof request !== 'object' ||
        Array.isArray(request)
    ) {
        throw new Error('Unsupported AIGAS model or request body');
    }
    if (request.model !== undefined && request.model !== model) throw new Error('model must match the selected SKU');
    const expanded = expandedModels[model];
    const [resolution, minimum, maximum] = expanded
        ? [expanded.resolutions[0], expanded.min, expanded.max]
        : models[model];
    if (typeof request.prompt !== 'string' || !request.prompt.trim()) throw new Error('prompt is required');
    if (expanded?.promptMax && Array.from(request.prompt).length > expanded.promptMax) {
        throw new Error(`prompt must be at most ${expanded.promptMax} characters for this model`);
    }
    const duration = integerSeconds(request.duration ?? request.seconds);
    if (duration === null || duration < minimum || duration > maximum) {
        throw new Error(`duration must be ${minimum} to ${maximum} seconds for this model`);
    }
    if (request.seconds != null && integerSeconds(request.seconds) !== duration) {
        throw new Error('duration and seconds must match');
    }
    if (request.resolution != null && request.resolution !== resolution) {
        throw new Error(`resolution must be ${resolution} for this model`);
    }
    if (
        request.aspect_ratio !== undefined &&
        (!aspectRatios.has(request.aspect_ratio) || (request.aspect_ratio === '21:9' && noUltrawideModels.has(model)))
    ) {
        throw new Error('Unsupported aspect ratio for this model');
    }
    if (request.watermark !== undefined && typeof request.watermark !== 'boolean') {
        throw new Error('watermark must be a boolean');
    }
    if (request.watermark && noWatermarkModels.has(model)) throw new Error('This model does not support watermark');
    validateReferences(model, request, expanded?.references);

    const body = { model, prompt: request.prompt, duration, resolution };
    for (const field of ['aspect_ratio', 'references', 'images', 'videos', 'audios', 'watermark']) {
        if (request[field] !== undefined) body[field] = request[field];
    }
    return body;
}

function authHeaders(ctx) {
    if (ctx.baseUrl !== baseUrl || !ctx.apiKey) throw new Error('Set the AIGAS API address and channel key');
    return { Authorization: `Bearer ${ctx.apiKey}` };
}

export function buildSubmitRequest(ctx) {
    const body = validateRequest(ctx.model, ctx.requestBody);
    // Use the gateway's public task ID, rather than an ID provided by a customer in a shared vendor account.
    if (!/^[A-Za-z0-9_-]{1,55}$/.test(ctx.publicTaskId || '')) throw new Error('Gateway task ID is unavailable');
    body.out_task_id = `llmroute-${ctx.publicTaskId}`;
    return {
        url: `${baseUrl}/v1/videos`,
        method: 'POST',
        headers: { ...authHeaders(ctx), 'Content-Type': 'application/json' },
        body,
    };
}

export function parseSubmitResponse(_ctx, response) {
    const body = response.body || {};
    const taskId = body.task_id || body.id;
    if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('AIGAS response did not contain a task ID');
    return { taskId, taskData: { status: 'queued' } };
}

export function buildQueryRequest(ctx) {
    return { url: `${baseUrl}/v1/videos/${encodeURIComponent(ctx.taskId)}`, method: 'GET', headers: authHeaders(ctx) };
}

const taskStatuses = {
    queued: 'QUEUED',
    in_progress: 'IN_PROGRESS',
    completed: 'SUCCESS',
    failed: 'FAILURE',
};

function resultVideoUrl(data) {
    const url = data?.metadata?.url;
    // The host applies DNS, redirect, and address checks to artifact requests.
    return typeof url === 'string' && /^https:\/\/[A-Za-z0-9.-]+(?:\/|\?)/.test(url) ? url : '';
}

export function parseTaskResult(_ctx, body) {
    const status = taskStatuses[body?.status] || 'UNKNOWN';
    if (status === 'FAILURE') return { status, reason: 'Video generation failed' };
    if (status === 'SUCCESS') {
        const videoUrl = resultVideoUrl(body);
        return videoUrl ? { status, state: { videoUrl } } : { status };
    }
    const progress = Number(String(body?.progress ?? '').replace(/%$/, ''));
    return status === 'IN_PROGRESS' && progress > 0 && progress < 100
        ? { status, progress: `${progress}%` }
        : { status };
}

export function extractUsage(ctx) {
    const request = validateRequest(ctx.model, ctx.requestBody);
    return { seconds: request.duration };
}

export function extractUsageOnComplete(_ctx, taskResult, body) {
    // new-api also invokes this hook on non-terminal polls.
    if (body?.status !== 'completed') return {};
    if (taskResult?.status !== undefined && taskResult.status !== 'SUCCESS') return {};
    const seconds = integerSeconds(body.seconds);
    // The supplier documents this field as output duration. It is not the supplier's invoiced duration.
    return Number.isInteger(seconds) && seconds >= 4 && seconds <= 30 ? { seconds } : {};
}

function artifactUrl(ctx) {
    return resultVideoUrl({ metadata: { url: ctx?.state?.videoUrl } }) || resultVideoUrl(ctx?.data);
}

export function listArtifacts(task) {
    return task.status === 'SUCCESS' && artifactUrl(task) ? [{ key: 'video', type: 'video' }] : [];
}

export function buildContentRequest(ctx) {
    const url = artifactUrl(ctx);
    const method = ctx.clientRequest?.method;
    if (ctx.artifactKey !== 'video' || !url || (method !== 'GET' && method !== 'HEAD')) {
        throw new Error('Video artifact is unavailable');
    }
    if (url.startsWith(`${baseUrl}/`)) return { url, method, headers: authHeaders(ctx) };
    return { url, method, credentialless: true };
}

export const protocols = {
    openai_video: {
        decodeRequest(ctx) {
            if (ctx.body?.kind !== 'json') throw new Error('Use a JSON video request');
            const requestBody = validateRequest(ctx.model, ctx.body.value);
            return { kind: 'submit', model: ctx.model, requestBody };
        },
        render(_ctx, task) {
            const statuses = {
                NOT_START: 'queued',
                SUBMITTED: 'queued',
                QUEUED: 'queued',
                IN_PROGRESS: 'in_progress',
                SUCCESS: 'completed',
                FAILURE: 'failed',
            };
            const result = {
                id: task.task_id,
                object: 'video',
                model: task.properties?.origin_model_name || '',
                status: statuses[task.status] || 'unknown',
                created_at: Number(task.created_at || 0),
            };
            if (task.status === 'FAILURE')
                result.error = { code: 'video_generation_failed', message: 'Video generation failed' };
            return result;
        },
    },
};
