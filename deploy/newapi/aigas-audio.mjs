// AIGAS Seed Audio 1.5 asynchronous task plugin.
const baseUrl = 'https://www.aigasapi.com';
const model = 'seed-audio-1.5';
const allowedRequestFields = new Set(['model', 'prompt', 'references', 'out_task_id']);
const referenceLimits = { image: 1, video: 1, audio: 6 };

export const meta = {
    apiVersion: 1,
    key: 'aigas-audio',
    name: 'AIGAS Seed Audio',
    version: '1.0.0',
    author: { name: 'LLmRoute' },
    auth: 'api_key',
    baseUrl,
    models: [model],
    fetchMode: 'per_task',
    usageSchema: {
        calls: { type: 'number', unit: 'count', description: { en: 'Audio generation requests', zh: '音频生成次数' } },
    },
    routes: [
        {
            method: 'POST',
            path: '/v1/audio/generations',
            type: 'submit',
            decode: 'decodeSubmit',
            render: 'renderSubmit',
            models: [model],
        },
        {
            method: 'GET',
            path: '/v1/audio/generations/:task_id',
            type: 'query',
            render: 'renderTask',
        },
    ],
};

function publicUrl(value) {
    if (typeof value !== 'string' || /[\\\s]/.test(value)) return false;
    const match = /^https?:\/\/([^/?#]+)(?:[/?#][^\s]*)?$/i.exec(value);
    if (!match || match[1].includes('@')) return false;
    const authority = match[1].toLowerCase();
    const hostname = authority.replace(/:\d+$/, '').replace(/\.$/, '');
    if (
        !hostname ||
        hostname === 'localhost' ||
        /\.(?:localhost|local|internal|lan)$/.test(hostname) ||
        /^\[[^\]]+\]$/.test(hostname) ||
        /^(?:(?:0x[0-9a-f]+|\d+))(?:\.(?:(?:0x[0-9a-f]+|\d+)))*$/i.test(hostname)
    )
        return false;
    return true;
}

function validateRequest(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
        throw new Error('JSON body must be an object');
    }
    if (Object.keys(request).some((key) => !allowedRequestFields.has(key))) {
        throw new Error('Unsupported audio request field');
    }
    if (request.model !== model) throw new Error(`model must be ${model}`);
    if (typeof request.prompt !== 'string' || !request.prompt.trim()) throw new Error('prompt is required');

    const references = request.references ?? [];
    if (!Array.isArray(references)) throw new Error('references must be an array');
    const counts = { image: 0, video: 0, audio: 0 };
    const normalizedReferences = references.map((reference) => {
        if (!reference || typeof reference !== 'object' || Array.isArray(reference)) {
            throw new Error('Each reference must be an object');
        }
        const { type, role, url } = reference;
        if (!Object.hasOwn(referenceLimits, type) || role !== 'reference' || !publicUrl(url)) {
            throw new Error('Each reference needs a supported type, role "reference", and public HTTP(S) URL');
        }
        counts[type]++;
        if (counts[type] > referenceLimits[type]) throw new Error(`Too many ${type} references`);
        return { type, role, url };
    });

    if (counts.image && (counts.video || counts.audio)) {
        throw new Error('An image reference must be used alone');
    }
    return {
        model,
        prompt: request.prompt,
        ...(normalizedReferences.length ? { references: normalizedReferences } : {}),
    };
}

function authHeaders(ctx) {
    if (ctx.baseUrl !== baseUrl || !ctx.apiKey) throw new Error('Set the AIGAS API address and channel key');
    return { Authorization: `Bearer ${ctx.apiKey}` };
}

function taskIdentifier(body) {
    const id = body?.id ?? body?.task_id;
    if (typeof id !== 'string' || !id.trim()) throw new Error('AIGAS response did not contain a task ID');
    return id;
}

export function buildSubmitRequest(ctx) {
    const body = validateRequest(ctx.requestBody);
    if (!/^[A-Za-z0-9_-]{1,55}$/.test(ctx.publicTaskId || '')) throw new Error('Gateway task ID is unavailable');
    // The vendor key is shared across Portal users, so scope idempotency to the gateway task ID.
    body.out_task_id = `llmroute-${ctx.publicTaskId}`;
    return {
        url: `${baseUrl}/v1/audio/generations`,
        method: 'POST',
        headers: { ...authHeaders(ctx), 'Content-Type': 'application/json' },
        body,
    };
}

export function parseSubmitResponse(_ctx, response) {
    const body = response.body || {};
    return { taskId: taskIdentifier(body), taskData: body };
}

export function buildQueryRequest(ctx) {
    if (!ctx.taskId) throw new Error('AIGAS task ID is unavailable');
    return {
        url: `${baseUrl}/v1/audio/generations/${encodeURIComponent(ctx.taskId)}`,
        method: 'GET',
        headers: authHeaders(ctx),
    };
}

function outputUrl(body) {
    const value = body?.url;
    return publicUrl(value) ? value : '';
}

const mimeTypesByExtension = {
    aac: { type: 'audio', mimeType: 'audio/aac' },
    flac: { type: 'audio', mimeType: 'audio/flac' },
    m4a: { type: 'audio', mimeType: 'audio/mp4' },
    mp3: { type: 'audio', mimeType: 'audio/mpeg' },
    oga: { type: 'audio', mimeType: 'audio/ogg' },
    ogg: { type: 'audio', mimeType: 'audio/ogg' },
    opus: { type: 'audio', mimeType: 'audio/ogg' },
    wav: { type: 'audio', mimeType: 'audio/wav' },
    m4v: { type: 'video', mimeType: 'video/mp4' },
    mkv: { type: 'video', mimeType: 'video/x-matroska' },
    mov: { type: 'video', mimeType: 'video/quicktime' },
    mp4: { type: 'video', mimeType: 'video/mp4' },
    webm: { type: 'video', mimeType: 'video/webm' },
};

function mediaDetails(body, url) {
    const declared = String(body?.mime_type || body?.content_type || body?.media_type || '').toLowerCase();
    if (/^video\/[a-z0-9.+-]+$/.test(declared)) return { type: 'video', mimeType: declared };
    if (/^audio\/[a-z0-9.+-]+$/.test(declared)) return { type: 'audio', mimeType: declared };
    if (declared === 'video') return { type: 'video' };
    if (declared === 'audio') return { type: 'audio' };
    const path = String(url).split(/[?#]/, 1)[0];
    const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
    return mimeTypesByExtension[extension] || { type: 'audio' };
}

export function parseTaskResult(_ctx, body) {
    const statuses = {
        queued: 'QUEUED',
        in_progress: 'IN_PROGRESS',
        completed: 'SUCCESS',
        failed: 'FAILURE',
    };
    const status = statuses[body?.status] || 'UNKNOWN';
    if (status === 'FAILURE') {
        const error = body?.error;
        const reason = typeof error === 'string' ? error : error?.message;
        return { status, reason: typeof reason === 'string' && reason.trim() ? reason : 'Audio generation failed' };
    }
    if (status === 'SUCCESS') {
        const url = outputUrl(body);
        return url ? { status, state: { url, ...mediaDetails(body, url) } } : { status };
    }
    return { status };
}

export function extractUsage() {
    return { calls: 1 };
}

function artifact(task) {
    if (task?.status !== 'SUCCESS') return null;
    const url = outputUrl(task?.state) || outputUrl(task?.data);
    if (!url) return null;
    const details = mediaDetails(task?.data, url);
    const type = task?.state?.type === 'video' || task?.state?.type === 'audio' ? task.state.type : details.type;
    const mimeType = typeof task?.state?.mimeType === 'string' ? task.state.mimeType : details.mimeType;
    return { key: type, type, url, ...(mimeType ? { mimeType } : {}) };
}

export function listArtifacts(task) {
    const result = artifact(task);
    return result
        ? [{ key: result.key, type: result.type, ...(result.mimeType ? { mimeType: result.mimeType } : {}) }]
        : [];
}

export function buildContentRequest(ctx) {
    const result = artifact(ctx);
    const method = ctx.clientRequest?.method;
    if (!result || ctx.artifactKey !== result.key || (method !== 'GET' && method !== 'HEAD')) {
        throw new Error('Audio artifact is unavailable');
    }
    return { url: result.url, method, credentialless: true };
}

function taskData(task) {
    return task?.data && typeof task.data === 'object' && !Array.isArray(task.data) ? task.data : {};
}

function renderTask(ctx, task) {
    const body = { ...taskData(task) };
    const result = artifact(task);
    const artifactUrl = result && ctx.artifacts?.[result.key]?.url;
    const response = { id: task?.task_id, status: body.status };
    if (artifactUrl) response.url = artifactUrl;
    if (task?.status === 'FAILURE') {
        response.status = 'failed';
        const error = body.error;
        const reason = typeof error === 'string' ? error : error?.message;
        const failReason = typeof task.fail_reason === 'string' ? task.fail_reason.trim() : '';
        response.error = {
            message:
                (typeof reason === 'string' && reason.trim() ? reason.trim() : failReason) || 'Audio generation failed',
        };
    } else if (task?.status === 'SUCCESS') {
        response.status = 'completed';
    }
    return response;
}

export const native = {
    decodeSubmit(ctx) {
        if (ctx.body?.kind !== 'json') throw new Error('JSON body required');
        return { kind: 'submit', model, requestBody: validateRequest(ctx.body.value) };
    },
    renderSubmit(_ctx, task) {
        return { id: task?.task_id, status: taskData(task).status || 'queued' };
    },
    renderTask,
    error(_ctx, error) {
        return { error: { code: error.code, message: error.message } };
    },
};
