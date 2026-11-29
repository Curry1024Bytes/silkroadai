// LLmRoute Seedance task plugin.
//
// Serves the Seedance video models of the 「SD官转」 channels (ch13 and the
// customer-price copies ch23–26) against an Ark-compatible supplier. Written
// for LLmRoute; it does not reuse code from new-api's built-in doubao plugin.
//
// Billing contract: the four doubao-seedance models already have model-level
// billing_expr formulas written against doubao's usage facts
// (tokens / resolution / video_input). This plugin reports exactly those keys
// and values, so the formulas keep charging the same amount without any
// per-plugin override.

const TASKS_PATH = '/api/v3/contents/generations/tasks';
const NATIVE_TASKS_PATH = TASKS_PATH;
const SETTLE_DELIVERED_RESOLUTION = true;

// Per-sec token cost uses the max-pixel 16:9 size of each tier (Ark formula
// tokens = seconds × W × H × 24 / 1024). Completion replaces the estimate with
// the supplier's reported tokens.
const TIER_PIXELS = { '480p': [854, 480], '720p': [1280, 720], '1080p': [1920, 1080], '4k': [3840, 2160] };

// accepts: tiers a request may ask for. priced: tiers the usage schema declares
// (a superset, so a saved formula naming a tier stays valid). reserve: tier
// reserved when the request leaves resolution to the supplier. maxDuration:
// seconds reserved for a missing or -1 duration. pilot: the flash pilot limits.
const PROFILES = {
    seedance25: { accepts: ['480p', '720p', '1080p'], priced: ['480p', '720p', '1080p'], reserve: '1080p', maxDuration: 30 },
    seedance20: { accepts: ['480p', '720p', '1080p', '4k'], priced: ['480p', '720p', '1080p', '4k'], reserve: '1080p', maxDuration: 15 },
    // The supplier lists 1080p for Fast/Mini, but the live formulas only price
    // 480p/720p. Keep 1080p out of `accepts` until the six-cell formula is saved.
    seedance20Lite: { accepts: ['480p', '720p'], priced: ['480p', '720p', '1080p'], reserve: '720p', maxDuration: 15 },
    // Flash keeps the limits of the former llmroute_artsdance_flash plugin.
    flash: {
        accepts: ['480p', '720p'],
        priced: ['480p', '720p'],
        reserve: '720p',
        maxDuration: 4,
        pilot: { resolution: '720p', duration: 4, ratio: '16:9' },
    },
};

const MODELS = {
    'doubao-seedance-2-5-260628': 'seedance25',
    'doubao-seedance-2-0-260128': 'seedance20',
    'doubao-seedance-2-0-fast-260128': 'seedance20Lite',
    'doubao-seedance-2-0-mini-260615': 'seedance20Lite',
    'doubao-seedance-flash-261101': 'flash',
};


// Upstream→profile alias: used by profileOf when ctx.upstreamModel is the
// raw supplier name that does not appear as a client-facing key in MODELS.
const UPSTREAM_ALIASES = {
    'artsdance-2-5-flash-261101': 'flash',
};

// Ark body keys a client may set at the top level of POST /v1/videos.
const ARK_KEYS = [
    'resolution',
    'ratio',
    'duration',
    'frames',
    'seed',
    'camera_fixed',
    'watermark',
    'generate_audio',
    'return_last_frame',
    'service_tier',
    'execution_expires_after',
];

function usageSchema(profile) {
    const labels = {};
    for (const tier of profile.priced) labels[tier] = { en: tier, zh: tier };
    return {
        tokens: { type: 'number', unit: 'token', description: { en: 'Billing token unit price', zh: '计费 Token 单价' } },
        resolution: { enum: profile.priced, enumLabels: labels, description: { en: 'Output video resolution', zh: '输出视频分辨率' } },
        video_input: {
            enum: ['none', 'video'],
            enumLabels: { none: { en: 'No reference video', zh: '无参考视频' }, video: { en: 'With reference video', zh: '有参考视频' } },
            description: { en: 'Reference video input', zh: '参考视频输入' },
        },
    };
}

function usageExamples(profile) {
    const seconds = profile.pilot ? profile.pilot.duration : 5;
    return profile.priced.map((tier) => ({
        label: tier + ' · ' + seconds + 's',
        facts: { tokens: Math.round(estimateTokens(seconds, tier)), resolution: tier, video_input: 'none' },
    }));
}

function usageProfiles() {
    return Object.keys(PROFILES).map((name) => ({
        models: Object.keys(MODELS).filter((model) => MODELS[model] === name),
        schema: usageSchema(PROFILES[name]),
        examples: usageExamples(PROFILES[name]),
    }));
}

export const meta = {
    apiVersion: 1,
    key: 'llmroute_seedance',
    name: 'LLmRoute Seedance',
    description: { en: 'Seedance video generation through an Ark-compatible supplier', zh: 'Seedance 视频生成（方舟兼容上游）' },
    version: '1.1.0',
    author: { name: 'LLmRoute' },
    models: Object.keys(MODELS),
    fetchMode: 'per_task',
    usageSchema: usageSchema(PROFILES.seedance20),
    usageExamples: usageExamples(PROFILES.seedance20),
    usageProfiles: usageProfiles(),
    // Ark's own paths; the gateway also serves them under /llmroute_seedance.
    routes: [
        { method: 'POST', path: NATIVE_TASKS_PATH, type: 'submit', decode: 'createTask', render: 'taskCreated' },
        { method: 'GET', path: NATIVE_TASKS_PATH + '/:task_id', type: 'query', render: 'taskStatus' },
    ],
    protocols: ['openai_video'],
};

// ---------- helpers ----------

function text(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function isObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function profileOf(ctx) {
    for (const name of [ctx && ctx.upstreamModel, ctx && ctx.model].map(text)) {
        if (Object.hasOwn(MODELS, name)) return PROFILES[MODELS[name]];
    }
    // Check upstream alias (supplier name that is not a client-facing key).
    for (const name of [ctx && ctx.upstreamModel, ctx && ctx.model].map(text)) {
        if (Object.hasOwn(UPSTREAM_ALIASES, name)) return PROFILES[UPSTREAM_ALIASES[name]];
    }
    throw new Error('unsupported model');
}

function estimateTokens(seconds, tier) {
    const [width, height] = TIER_PIXELS[tier];
    return (seconds * width * height * 24) / 1024;
}

// "720p", "4K", or a WxH size → tier; anything else → null.
function tierOf(value) {
    const raw = text(String(value ?? '')).toLowerCase();
    if (!raw) return null;
    if (Object.hasOwn(TIER_PIXELS, raw)) return raw;
    const parts = raw.replace('*', 'x').split('x').map(Number);
    if (parts.length !== 2 || !parts.every((n) => Number.isFinite(n) && n > 0)) return null;
    const longest = Math.max(parts[0], parts[1]);
    if (longest >= 3840) return '4k';
    if (longest >= 1920) return '1080p';
    if (longest >= 1280) return '720p';
    return '480p';
}

function hasVideo(content) {
    return Array.isArray(content) && content.some((item) => isObject(item) && (item.type === 'video_url' || Object.hasOwn(item, 'video_url')));
}

function hasReference(content) {
    return Array.isArray(content) && content.some((item) => isObject(item) && item.type !== 'text');
}

function checkSeconds(value) {
    if (value === undefined || value === null || value === '') return undefined;
    const seconds = Number(value);
    if (seconds !== -1 && (!Number.isFinite(seconds) || seconds <= 0 || seconds > 3600))
        throw new Error('duration must be -1 or between 1 and 3600');
    return seconds;
}

function draftIds(content) {
    if (!Array.isArray(content)) return [];
    return content
        .filter((item) => isObject(item) && item.type === 'draft_task' && isObject(item.draft_task))
        .map((item) => text(item.draft_task.id))
        .filter(Boolean);
}

// Public draft task ids → the supplier's own ids.
function resolveDrafts(content, originTasks) {
    if (!Array.isArray(content)) return content;
    return content.map((item) => {
        if (!isObject(item) || item.type !== 'draft_task' || !isObject(item.draft_task)) return item;
        const id = text(item.draft_task.id);
        if (!id) return item;
        const origin = (originTasks || []).find((task) => task && task.taskId === id);
        const upstream = origin ? text(origin.upstreamTaskId) : '';
        if (!upstream) throw new Error('origin task is unavailable');
        return { ...item, draft_task: { ...item.draft_task, id: upstream } };
    });
}

function withDrafts(intent, content) {
    const ids = draftIds(content);
    if (ids.length) intent.originTaskIds = ids;
    return intent;
}

// The Ark body this task sends, minus `model`. Both decoders store it as
// requestBody.ark so usage facts and the submit body read the same values.
function arkBody(ctx) {
    const req = (ctx && ctx.requestBody) || {};
    if (!isObject(req.ark)) throw new Error('missing request body');
    return req.ark;
}

// Validated tier, reserved seconds and reference-video flag of a task.
function plan(ctx) {
    const profile = profileOf(ctx);
    const body = arkBody(ctx);
    const requested = body.resolution === undefined ? null : tierOf(body.resolution);
    if (body.resolution !== undefined && !requested) throw new Error('resolution must be one of ' + profile.accepts.join(', '));
    if (requested && !profile.accepts.includes(requested))
        throw new Error(text(ctx.model) + ' resolution must be one of ' + profile.accepts.join(', '));
    const tier = requested || profile.reserve;
    let seconds = checkSeconds(body.duration);
    if (seconds === undefined || seconds === -1) {
        const frames = Number(body.frames);
        seconds = Number.isFinite(frames) && frames > 0 ? Math.floor(frames / 24) : profile.maxDuration;
    }
    if (!(seconds > 0)) seconds = profile.maxDuration;
    if (profile.pilot) {
        if (seconds !== profile.pilot.duration || (body.ratio !== undefined && body.ratio !== profile.pilot.ratio))
            throw new Error('this model currently requires ' + profile.pilot.duration + ' seconds and a ' + profile.pilot.ratio + ' aspect ratio');
    }
    return { profile, tier, seconds: Math.min(seconds, 3600), video: hasVideo(body.content) };
}

function submitIntent(model, body) {
    // Other plugins may serve the same native path; leave models we do not declare to them.
    if (!Object.hasOwn(MODELS, model)) throw new Error('unsupported model: ' + model);
    if (!Array.isArray(body.content) || !body.content.some(isObject)) throw new Error('content is required');
    if (body.callback_url !== undefined && body.callback_url !== null && body.callback_url !== '')
        throw new Error('callback_url is not supported; query the task instead');
    const ark = { ...body };
    delete ark.model;
    delete ark.callback_url;
    const profile = PROFILES[MODELS[model]];
    if (profile && profile.pilot) {
        if (ark.resolution === undefined) ark.resolution = profile.pilot.resolution;
        if (ark.duration === undefined) ark.duration = profile.pilot.duration;
        if (ark.ratio === undefined) ark.ratio = profile.pilot.ratio;
    }
    return withDrafts(
        { kind: 'submit', model, action: hasReference(ark.content) ? 'image_to_video' : 'text_to_video', requestBody: { model, ark } },
        ark.content,
    );
}

const ARK_STATUS = { NOT_START: 'queued', SUBMITTED: 'queued', QUEUED: 'queued', IN_PROGRESS: 'running', SUCCESS: 'succeeded', FAILURE: 'failed' };

const ERROR_CODES = {
    400: 'InvalidParameter',
    401: 'AuthenticationError',
    403: 'AccessDenied',
    404: 'NotFound',
    408: 'RequestTimeout',
    413: 'InvalidParameter',
    429: 'AccountRateLimitExceeded',
};

// ---------- native Ark routes ----------

export const native = {
    createTask(ctx) {
        if (!ctx.body || ctx.body.kind !== 'json' || !isObject(ctx.body.value)) throw new Error('JSON object required');
        const body = ctx.body.value;
        const model = text(body.model);
        if (!model) throw new Error('model is required');
        if (body.content !== undefined && !Array.isArray(body.content)) throw new Error('content must be an array');
        checkSeconds(body.duration);
        return submitIntent(model, body);
    },
    taskCreated(_ctx, task) {
        const data = isObject(task.data) ? task.data : {};
        return { ...data, id: task.task_id };
    },
    // Before the first poll the task holds only the create reply ({id}); the
    // gateway may also fail a task the supplier still reports as running.
    taskStatus(_ctx, task) {
        const data = isObject(task.data) ? task.data : {};
        const output = { ...data, id: task.task_id };
        if (typeof output.status !== 'string') output.status = ARK_STATUS[task.status] || 'queued';
        if (task.status === 'FAILURE' && (output.status === 'queued' || output.status === 'running')) {
            output.status = 'failed';
            output.error = { code: 'InternalServiceError', message: task.fail_reason || 'task failed' };
        }
        return output;
    },
    error(_ctx, error) {
        return { error: { code: ERROR_CODES[error.httpStatus] || 'InternalServiceError', message: error.message } };
    },
};

// ---------- OpenAI video protocol (POST /v1/videos) ----------

function videoFields(ctx) {
    if (!ctx.body) throw new Error('JSON or multipart body required');
    if (ctx.body.kind === 'json') {
        if (!isObject(ctx.body.value)) throw new Error('JSON object required');
        return { ...ctx.body.value };
    }
    if (ctx.body.kind !== 'multipart') throw new Error('JSON or multipart body required');
    if ((ctx.body.files || []).length) throw new Error('image and video references must be URLs');
    const fields = {};
    for (const [name, values] of Object.entries(ctx.body.fields || {})) {
        if (values.length > 1) throw new Error(name + ' must be provided once');
        fields[name] = values[0];
    }
    if (fields.metadata !== undefined) {
        try {
            fields.metadata = JSON.parse(fields.metadata);
        } catch {
            throw new Error('metadata must be a JSON object string');
        }
    }
    for (const key of ['duration', 'seconds', 'frames', 'seed']) {
        if (fields[key] !== undefined) fields[key] = Number(fields[key]);
    }
    for (const key of ['camera_fixed', 'watermark', 'generate_audio', 'return_last_frame']) {
        if (fields[key] === 'true') fields[key] = true;
        else if (fields[key] === 'false') fields[key] = false;
    }
    return fields;
}

function decodeVideo(ctx) {
    const req = videoFields(ctx);
    const metadata = req.metadata === undefined ? {} : req.metadata;
    if (!isObject(metadata)) throw new Error('metadata must be an object');
    if (req.callback_url !== undefined && req.callback_url !== null && req.callback_url !== '')
        throw new Error('callback_url is not supported; query the task instead');
    const body = { ...metadata };
    for (const key of ARK_KEYS) {
        if (req[key] !== undefined) body[key] = req[key];
    }
    if (req.seconds !== undefined) body.duration = req.seconds;
    const seconds = checkSeconds(body.duration);
    if (seconds !== undefined) body.duration = seconds;
    if (body.resolution === undefined && req.size !== undefined) {
        const tier = tierOf(req.size);
        if (!tier) throw new Error('size must be a resolution tier or WxH');
        body.resolution = tier;
    }
    if (req.images !== undefined && !Array.isArray(req.images)) throw new Error('images must be an array');
    const images = [];
    for (const value of [req.image, req.input_reference].concat(req.images || [])) {
        const url = text(value);
        if (url && !images.includes(url)) images.push(url);
    }
    if (req.content !== undefined && !Array.isArray(req.content)) throw new Error('content must be an array');
    const extra = Array.isArray(metadata.content) ? metadata.content.filter((item) => isObject(item) && item.type !== 'text') : [];
    // A full Ark content array at the top level is used as given (prompt/images are appended).
    if (Array.isArray(req.content)) extra.push(...req.content.filter((item) => isObject(item) && (item.type !== 'text' || text(item.text))));
    const content = images.map((url) => ({ type: 'image_url', image_url: { url } })).concat(extra);
    const prompt = text(req.prompt);
    if (prompt || !content.length) content.push({ type: 'text', text: prompt });
    content.sort((x, y) => (x.type === 'text') - (y.type === 'text'));
    body.content = content;
    return submitIntent(ctx.model, body);
}

const VIDEO_STATUS = { NOT_START: 'queued', SUBMITTED: 'queued', QUEUED: 'queued', IN_PROGRESS: 'in_progress', SUCCESS: 'completed', FAILURE: 'failed' };

export const protocols = {
    openai_video: {
        decodeRequest: decodeVideo,
        render(ctx, task) {
            const data = isObject(task.data) ? task.data : {};
            const output = {
                id: task.task_id,
                object: 'video',
                model: text(ctx && ctx.model) || (task.properties ? task.properties.origin_model_name || '' : ''),
                status: VIDEO_STATUS[task.status] || 'unknown',
                progress: Number(String(task.progress || '0').replace('%', '')) || 0,
                created_at: task.created_at,
                completed_at: task.updated_at,
            };
            if (task.status === 'FAILURE') {
                const error = isObject(data.error) ? data.error : {};
                output.error = { code: text(error.code) || 'task_failed', message: text(error.message) || task.fail_reason || 'task failed' };
            }
            return output;
        },
    },
};

// ---------- driver hooks ----------

function supplier(ctx, path, method) {
    return {
        url: String(ctx.baseUrl || '').replace(/\/+$/, '') + path,
        method,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + ctx.apiKey },
    };
}

export function buildSubmitRequest(ctx) {
    // Rejects tiers or durations the model does not take before quota is reserved.
    plan(ctx);
    const ark = arkBody(ctx);
    const model = text(ctx.upstreamModel) || text(ctx.requestBody.model);
    const body = { model, ...ark, content: resolveDrafts(ark.content, ctx.originTasks) };
    return {
        ...supplier(ctx, TASKS_PATH, 'POST'),
        body,
        action: hasReference(body.content) ? 'image_to_video' : 'text_to_video',
        rewriteModel: model,
    };
}

export function parseSubmitResponse(_ctx, resp) {
    const id = resp && resp.body ? text(resp.body.id) : '';
    if (!id) throw new Error('task_id is empty');
    return { taskId: id, taskData: resp.body };
}

// Submit-time facts, keyed exactly as the formulas already saved for these
// models expect them.
export function extractUsage(ctx) {
    // Legacy per-call pricing multiplies every returned ratio; these models are
    // priced by expression, so no ratio is returned.
    if (ctx.usagePurpose === 'billing_ratios') return null;
    const { tier, seconds, video } = plan(ctx);
    return { tokens: estimateTokens(seconds, tier), resolution: tier, video_input: video ? 'video' : 'none' };
}

export function buildQueryRequest(ctx) {
    return supplier(ctx, TASKS_PATH + '/' + encodeURIComponent(ctx.taskId), 'GET');
}

export function parseTaskResult(_ctx, body) {
    const status = body && body.status;
    if (status === 'queued') return { status: 'QUEUED', progress: '10%' };
    if (status === 'running') return { status: 'IN_PROGRESS', progress: '50%' };
    if (status === 'succeeded') {
        const result = { status: 'SUCCESS', progress: '100%', url: text(body.content && body.content.video_url) };
        const usage = body.usage || {};
        const completion = Number(usage.completion_tokens || 0);
        const total = Number(usage.total_tokens || 0);
        if (Number.isFinite(completion) && completion > 0) result.completionTokens = completion;
        if (Number.isFinite(total) && total > 0) result.totalTokens = total;
        return result;
    }
    if (status === 'failed' || status === 'expired' || status === 'cancelled') {
        const reason = body.error && body.error.message ? body.error.message : status;
        return { status: 'FAILURE', progress: '100%', reason };
    }
    return { status: 'UNKNOWN', reason: 'unrecognized status: ' + String(status || '') };
}

// Settles on the supplier's reported tokens and delivered tier.
export function extractUsageOnComplete(task, _result, body) {
    if (!body || body.status !== 'succeeded') return {};
    const facts = {};
    const usage = body.usage || {};
    let tokens = Number(usage.completion_tokens);
    if (!Number.isFinite(tokens) || tokens <= 0) tokens = Number(usage.total_tokens);
    if (Number.isFinite(tokens) && tokens > 0) facts.tokens = tokens;
    if (!SETTLE_DELIVERED_RESOLUTION) return facts;
    const tier = tierOf((body.content && body.content.resolution) || body.resolution);
    let profile = null;
    try {
        profile = profileOf(task);
    } catch {
        profile = null;
    }
    if (tier && profile && profile.priced.includes(tier)) facts.resolution = tier;
    return facts;
}

export function listArtifacts(task) {
    if (task.status !== 'SUCCESS') return [];
    const content = (isObject(task.data) && task.data.content) || {};
    const artifacts = [];
    if (text(content.video_url)) artifacts.push({ key: 'video', type: 'video', mimeType: 'video/mp4' });
    if (text(content.last_frame_url)) artifacts.push({ key: 'last_frame', type: 'image', mimeType: 'image/png' });
    return artifacts;
}

export function buildContentRequest(ctx) {
    const content = (isObject(ctx.data) && ctx.data.content) || {};
    const urls = { video: content.video_url, last_frame: content.last_frame_url };
    const url = Object.hasOwn(urls, ctx.artifactKey) ? text(urls[ctx.artifactKey]) : '';
    if (!url) throw new Error('artifact_not_found');
    return { url, method: ctx.clientRequest.method, credentialless: true };
}
