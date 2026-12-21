// Dedicated AIGAS Seedance task plugin for the six exact per-request SKUs.
const baseUrl = 'https://www.aigasapi.com';
const defaultAspectRatios = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'];
const models = {
    'sd-2.0-720-900': {
        resolution: '720p',
        aspectRatios: ['9:16', '16:9'],
        min: 15,
        max: 15,
        promptMax: 15000,
        imageRequired: true,
        references: { image: 9, video: 0, audio: 0, total: 9 },
    },
    'sd-2.0-720P-官转版': {
        resolution: '720p',
        watermark: true,
        min: 4,
        max: 15,
        promptMax: 5000,
        references: { image: 9, video: 0, audio: 3, total: 12 },
    },
    'sd-2.5-480-fixed': {
        resolution: '480p',
        min: 4,
        max: 30,
        promptMax: 15000,
        references: { image: 30, video: 10, audio: 10, total: 50 },
    },
    'sd-2.5-720-301010vip': {
        resolutions: ['720p', '1080p'],
        defaultResolution: '720p',
        watermark: true,
        min: 4,
        max: 30,
        promptMax: 5000,
        references: { image: 30, video: 10, audio: 10, total: 50 },
    },
    'sd-2.5-flash-720anci': {
        resolution: '720p',
        aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16'],
        min: 4,
        max: 30,
        promptMax: 15000,
        references: { image: 10, video: 5, audio: 5, total: 20 },
    },
    'sd-2.6-flash-720-fixed': {
        resolution: '720p',
        min: 4,
        max: 30,
        promptMax: 15000,
        references: { image: 10, video: 5, audio: 5, total: 20 },
    },
};

export const meta = {
    apiVersion: 1,
    key: 'aigas-seedance-per-call',
    name: 'AIGAS Seedance Per Request',
    version: '1.0.1',
    author: { name: 'LLmRoute' },
    auth: 'api_key',
    baseUrl,
    models: Object.keys(models),
    fetchMode: 'per_task',
    protocols: ['openai_video'],
    usageSchema: {
        calls: {
            type: 'number',
            unit: 'count',
            description: { en: 'Video generation requests', zh: '视频生成次数' },
        },
    },
    usageExamples: [{ label: '1 call', facts: { calls: 1 } }],
};

function validateRequest(model, request) {
    if (
        typeof model !== 'string' ||
        !Object.hasOwn(models, model) ||
        !request ||
        typeof request !== 'object' ||
        Array.isArray(request)
    ) {
        throw new Error('Unsupported AIGAS per-request Seedance model or request body');
    }
    const spec = models[model];
    if (request.model !== undefined && request.model !== model) throw new Error('model must match the selected SKU');
    for (const value of [request.duration, request.seconds]) {
        if (value != null && typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) {
            throw new Error('duration must be an integer number of seconds');
        }
    }
    if (typeof request.prompt !== 'string' || !request.prompt.trim()) throw new Error('prompt is required');
    if (Array.from(request.prompt).length > spec.promptMax)
        throw new Error(`prompt must be at most ${spec.promptMax} characters for this model`);

    const duration = Number(request.duration ?? request.seconds);
    if (!Number.isInteger(duration) || duration < spec.min || duration > spec.max) {
        throw new Error(`duration must be ${spec.min} to ${spec.max} seconds for this model`);
    }
    if (request.duration != null && request.seconds != null && Number(request.seconds) !== duration) {
        throw new Error('duration and seconds must match');
    }
    const allowedResolutions = spec.resolutions ?? [spec.resolution];
    const resolution = request.resolution ?? spec.defaultResolution ?? spec.resolution;
    if (!allowedResolutions.includes(resolution)) {
        throw new Error(`resolution must be ${allowedResolutions.join(' or ')} for this model`);
    }
    const aspectRatios = spec.aspectRatios ?? defaultAspectRatios;
    if (request.aspect_ratio !== undefined && !aspectRatios.includes(request.aspect_ratio)) {
        throw new Error('Unsupported aspect ratio for this model');
    }
    if (request.watermark !== undefined && typeof request.watermark !== 'boolean') {
        throw new Error('watermark must be a boolean');
    }
    if (request.watermark && !spec.watermark) throw new Error('This model does not support watermark');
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
    const limits = spec.references;
    if (
        counts.image > limits.image ||
        counts.video > limits.video ||
        counts.audio > limits.audio ||
        counts.image + counts.video + counts.audio > limits.total
    ) {
        throw new Error('Reference count exceeds the public AIGAS model capabilities');
    }
    if (spec.imageRequired && counts.image === 0) throw new Error('This model requires at least one image reference');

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

const taskStatuses = { queued: 'QUEUED', in_progress: 'IN_PROGRESS', completed: 'SUCCESS', failed: 'FAILURE' };

function resultVideoUrl(data) {
    const url = data?.metadata?.url;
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

export function extractUsage() {
    return { calls: 1 };
}

export function extractUsageOnComplete(_ctx, taskResult, body) {
    // The settlement callback can omit the poll body. Explicit non-success polls have no final usage.
    if (taskResult?.status !== undefined && taskResult.status !== 'SUCCESS') return {};
    if (body?.status !== undefined && body.status !== 'completed') return {};
    return { calls: 1 };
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
