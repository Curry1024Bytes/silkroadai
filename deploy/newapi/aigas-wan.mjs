// AIGAS Wan 3.0 fixed-resolution SKUs. The plugin source is uploaded to new-api as a self-contained module.
const models = {
    'wan3.0-480p-官方版': '480p',
    'wan3.0-720p-官方版': '720p',
    'wan3.0-1080p-官方版': '1080p',
    'wan3.0-480p-prime-官方版': '480p',
    'wan3.0-720p-prime-官方版': '720p',
    'wan3.0-1080p-prime-官方版': '1080p',
};
const baseUrl = 'https://www.aigasapi.com';
const aspectRatios = new Set(['16:9', '4:3', '1:1', '3:4', '9:16']);
const referenceLimits = { image: 10, video: 5, audio: 5 };
const legacyReferenceFields = { images: 'image', videos: 'video', audios: 'audio' };

export const meta = {
    apiVersion: 1,
    key: 'aigas-wan',
    name: 'AIGAS Wan 3.0',
    version: '1.0.0',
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

function videoSeconds(value) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
    const seconds = Number(value);
    return Number.isInteger(seconds) && seconds >= 4 && seconds <= 30 ? seconds : null;
}

function publicReferenceUrl(value) {
    return typeof value === 'string' && /^https?:\/\/[^\s/?#@]+(?:[/?#][^\s]*)?$/i.test(value);
}

function videoReferences(request) {
    const legacy = Object.keys(legacyReferenceFields).filter((key) => request[key] != null);
    if (request.references != null && legacy.length) throw new Error('Use references or images/videos/audios');
    const refs = request.references;
    if (refs == null) {
        for (const key of legacy) {
            const urls = request[key];
            if (
                !Array.isArray(urls) ||
                urls.length > referenceLimits[legacyReferenceFields[key]] ||
                !urls.every(publicReferenceUrl)
            )
                throw new Error(`Invalid ${key} reference URLs`);
        }
        return Object.fromEntries(legacy.map((key) => [key, request[key]]));
    }

    if (!Array.isArray(refs)) throw new Error('references must be an array');
    const counts = { image: 0, video: 0, audio: 0 };
    const imageRoles = { reference: 0, first_frame: 0, last_frame: 0 };
    const references = refs.map((ref) => {
        const { type, role, url } = ref ?? {};
        if (
            !Object.hasOwn(referenceLimits, type) ||
            !Object.hasOwn(imageRoles, role) ||
            (type !== 'image' && role !== 'reference') ||
            !publicReferenceUrl(url)
        )
            throw new Error('Invalid structured video reference');
        if (++counts[type] > referenceLimits[type]) throw new Error(`Too many ${type} references`);
        if (type === 'image') imageRoles[role]++;
        return { type, role, url };
    });
    const { reference, first_frame, last_frame } = imageRoles;
    if (first_frame > 1 || last_frame > 1 || (last_frame && !first_frame) || (reference && (first_frame || last_frame)))
        throw new Error('Use at most one first frame and one last frame, with no ordinary image references');
    return { references };
}

function validateRequest(model, request) {
    if (!Object.hasOwn(models, model) || !request || typeof request !== 'object' || Array.isArray(request))
        throw new Error('Unsupported AIGAS Wan model or request body');
    const resolution = models[model];
    if (
        typeof request.prompt !== 'string' ||
        !request.prompt.trim() ||
        request.prompt.length > 10000 ||
        Array.from(request.prompt).length > 5000
    )
        throw new Error('prompt must contain 1 to 5000 characters');
    const duration = videoSeconds(request.duration ?? request.seconds);
    if (duration === null) throw new Error('duration must be 4 to 30 seconds');
    if (request.duration != null && request.seconds != null && videoSeconds(request.seconds) !== duration)
        throw new Error('duration and seconds must match');
    if (request.resolution != null && request.resolution !== resolution)
        throw new Error(`resolution must be ${resolution} for this model`);
    if (request.aspect_ratio != null && !aspectRatios.has(request.aspect_ratio))
        throw new Error('Unsupported aspect ratio');
    if (request.watermark != null && request.watermark !== false) throw new Error('Wan 3.0 does not support watermark');

    const body = { model, prompt: request.prompt, duration, resolution, ...videoReferences(request) };
    if (request.aspect_ratio != null) body.aspect_ratio = request.aspect_ratio;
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
    if (body?.status !== 'completed') return {};
    const seconds = videoSeconds(body.seconds);
    // AIGAS documents seconds as the output length. The initial reservation remains when it is absent.
    return seconds === null ? {} : { seconds };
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
