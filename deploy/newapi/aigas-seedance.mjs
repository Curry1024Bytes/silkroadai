// AIGAS per-second Seedance catalog snapshot, 2026-11-20.
// Each API model ID is the exact upstream ID. Rows contain its resolution and duration limits.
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
    'sd-2.5-flash-720-novideo': ['720p', 4, 30],
    'sd-2.5-flash-720P': ['720p', 4, 30],
    'sd-2.5-官方版-480p': ['480p', 4, 30],
    'sd-2.5-官方版-720p': ['720p', 4, 30],
};

const noVideoReferenceModels = new Set(['sd-2-vip-1080', 'sd-2-vip-4k', 'sd-2.5-4k']);
const baseUrl = 'https://www.aigasapi.com';

export const meta = {
    apiVersion: 1,
    key: 'aigas-seedance',
    name: 'AIGAS Seedance',
    version: '0.2.1',
    author: { name: 'LLmRoute' },
    auth: 'api_key',
    baseUrl,
    models: Object.keys(models),
    fetchMode: 'per_task',
    protocols: ['openai_video'],
    usageSchema: {
        seconds: { type: 'number', unit: 'second', description: { en: 'Output duration', zh: '成片时长' } },
    },
    usageExamples: [{ label: '5s', facts: { seconds: 5 } }],
};

function validateRequest(model, request) {
    const spec = models[model];
    if (!spec || !request || typeof request !== 'object' || Array.isArray(request)) {
        throw new Error('Unsupported AIGAS model or request body');
    }
    const [resolution, minimum, maximum] = spec;
    if (typeof request.prompt !== 'string' || !request.prompt.trim()) throw new Error('prompt is required');

    const duration = Number(request.duration ?? request.seconds);
    if (!Number.isInteger(duration) || duration < minimum || duration > maximum) {
        throw new Error(`duration must be ${minimum} to ${maximum} seconds for this model`);
    }
    if (request.duration != null && request.seconds != null && Number(request.seconds) !== duration) {
        throw new Error('duration and seconds must match');
    }
    if (request.resolution != null && request.resolution !== resolution) {
        throw new Error(`resolution must be ${resolution} for this model`);
    }
    for (const field of ['references', 'images', 'videos', 'audios']) {
        if (request[field] != null && !Array.isArray(request[field])) throw new Error(`${field} must be an array`);
    }
    if (request.references != null && [request.images, request.videos, request.audios].some((item) => item != null)) {
        throw new Error('Use references or images/videos/audios');
    }
    if (
        (model.endsWith('-novideo') || noVideoReferenceModels.has(model)) &&
        (request.videos?.length || request.references?.some((item) => item?.type === 'video'))
    ) {
        throw new Error('Video references are unavailable for this model');
    }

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
    return { seconds: validateRequest(ctx.model, ctx.requestBody).duration };
}

export function extractUsageOnComplete(_task, _taskResult, body) {
    const seconds = Number(body?.seconds);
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
