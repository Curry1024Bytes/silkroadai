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

function unsafeIpv4(hostname) {
    const octets = hostname.split('.').map(Number);
    if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
        return true;
    }

    const [first, second, third] = octets;
    return (
        first === 0 ||
        first === 10 ||
        first === 127 ||
        first >= 224 ||
        (first === 100 && second >= 64 && second <= 127) ||
        (first === 169 && second === 254) ||
        (first === 172 && second >= 16 && second <= 31) ||
        (first === 192 && second === 0 && (third === 0 || third === 2)) ||
        (first === 192 && second === 88 && third === 99) ||
        (first === 192 && second === 168) ||
        (first === 198 && (second === 18 || second === 19)) ||
        (first === 198 && second === 51 && third === 100) ||
        (first === 203 && second === 0 && third === 113)
    );
}

function ipv6Groups(hostname) {
    let value = hostname.slice(1, -1).toLowerCase();
    if (!value || value.includes('%')) return null;

    const embeddedIpv4 = /(?:^|:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
    if (embeddedIpv4) {
        if (unsafeIpv4(embeddedIpv4[1])) return null;
        const [first, second, third, fourth] = embeddedIpv4[1].split('.').map(Number);
        const replacement = `${((first << 8) | second).toString(16)}:${((third << 8) | fourth).toString(16)}`;
        value = value.replace(embeddedIpv4[1], replacement);
    }

    const halves = value.split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
    const groups = [...left, ...Array(missing).fill('0'), ...right].map((group) => {
        if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
        return Number.parseInt(group, 16);
    });
    return groups.length === 8 && groups.every((group) => group !== null) ? groups : null;
}

function unsafeIpv6(hostname) {
    const groups = ipv6Groups(hostname);
    if (!groups) return true;

    const allZeroPrefix = groups.slice(0, 5).every((group) => group === 0);
    const mappedIpv4 = allZeroPrefix && groups[5] === 0xffff;
    if (mappedIpv4) {
        const first = groups[6] >> 8;
        const second = groups[6] & 255;
        const third = groups[7] >> 8;
        const fourth = groups[7] & 255;
        return unsafeIpv4(`${first}.${second}.${third}.${fourth}`);
    }

    const ipv4Compatible = groups.slice(0, 6).every((group) => group === 0);
    const uniqueLocal = (groups[0] & 0xfe00) === 0xfc00;
    const linkLocal = (groups[0] & 0xffc0) === 0xfe80;
    const siteLocal = (groups[0] & 0xffc0) === 0xfec0;
    const multicast = (groups[0] & 0xff00) === 0xff00;
    const documentation = groups[0] === 0x2001 && groups[1] === 0x0db8;
    return ipv4Compatible || uniqueLocal || linkLocal || siteLocal || multicast || documentation;
}

function publicUrl(value) {
    if (
        typeof value !== 'string' ||
        !/^https?:\/\//i.test(value) ||
        value.trim() !== value ||
        /[\s\\\u0000-\u001f]/.test(value)
    ) {
        return false;
    }

    const authority = /^https?:\/\/([^/?#]+)(?:[/?#].*)?$/i.exec(value)?.[1];
    if (!authority || authority.includes('@')) return false;

    let hostname = authority;
    let port;
    if (hostname.startsWith('[')) {
        const ipv6 = /^(\[[^\]]+\])(?::(\d+))?$/.exec(hostname);
        if (!ipv6) return false;
        [, hostname, port] = ipv6;
    } else {
        const domain = /^([^:]+)(?::(\d+))?$/.exec(hostname);
        if (!domain) return false;
        [, hostname, port] = domain;
    }
    if (port !== undefined && (port.length > 5 || !Number.isSafeInteger(Number(port)) || Number(port) > 65535)) {
        return false;
    }

    hostname = hostname.toLowerCase().replace(/\.$/, '');
    if (hostname.startsWith('[')) return !unsafeIpv6(hostname);
    if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+))*$/i.test(hostname)) return !unsafeIpv4(hostname);

    // The plugin cannot resolve DNS or validate redirects, so this only rejects unsafe URL syntax and literals.
    const reservedSuffixes = [
        'localhost',
        'local',
        'localdomain',
        'internal',
        'lan',
        'home.arpa',
        'test',
        'invalid',
        'example',
        'onion',
    ];
    if (
        !/^[a-z0-9.-]+$/.test(hostname) ||
        hostname.length > 253 ||
        hostname.split('.').some((label) => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))
    ) {
        return false;
    }
    return (
        hostname.includes('.') &&
        !reservedSuffixes.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`))
    );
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
        if (!url) return { status: 'UNKNOWN' };
        return { status, state: { url, ...mediaDetails(body, url) } };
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
